import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../services/database.service.js';
import type { AccountClaims } from './cognito-token-verifier.js';
import { isAdmin } from './admin-role.js';

/** How long one instance trusts a disabled-marker read. */
export const DISABLED_CACHE_MS = 5_000;

/**
 * Whether a caller may use admin powers right now (#117).
 *
 * The `admin` group claim in an ID token stays valid until the token
 * expires (15 minutes by default), even after an admin disables the
 * account. Disabling writes a `__disabled:<sub>` marker in the job store,
 * so every admin decision (the admin routes, unlimited credits, the per-tab
 * and per-IP limits) also checks that marker: one consistent GetItem,
 * remembered for a few seconds per instance. Cognito is never called here.
 */
@Injectable()
export class AdminAccessService {
  private readonly logger = new Logger(AdminAccessService.name);
  private readonly cache = new Map<string, { disabled: boolean; until: number }>();

  constructor(private readonly database: DatabaseService) {}

  /** An admin by the token's groups whose account is not disabled. */
  async isActiveAdmin(
    claims: Pick<AccountClaims, 'sub' | 'groups'> | null | undefined
  ): Promise<boolean> {
    if (!claims?.sub || !isAdmin(claims)) return false;
    return !(await this.isDisabled(claims.sub));
  }

  /**
   * Whether the account carries the disabled marker. A failed read counts
   * as disabled, so an outage can only take admin powers away.
   */
  async isDisabled(sub: string, now = Date.now()): Promise<boolean> {
    const cached = this.cache.get(sub);
    if (cached && cached.until > now) return cached.disabled;
    let disabled: boolean;
    try {
      disabled = await this.database.isOwnerDisabled(sub);
    } catch (error) {
      this.logger.warn(
        `Could not read an account's disabled marker; treating it as disabled: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return true;
    }
    this.remember(sub, disabled, now);
    return disabled;
  }

  /** Record a change this instance made, so it applies here at once. */
  remember(sub: string, disabled: boolean, now = Date.now()): void {
    // Keep the map bounded: drop expired entries once it grows.
    if (this.cache.size > 1000) {
      for (const [key, entry] of this.cache) {
        if (entry.until <= now) this.cache.delete(key);
      }
    }
    this.cache.set(sub, { disabled, until: now + DISABLED_CACHE_MS });
  }
}
