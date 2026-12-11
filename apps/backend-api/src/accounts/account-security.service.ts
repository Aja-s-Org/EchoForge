import { ForbiddenException, Injectable } from '@nestjs/common';
import type { AccountClaims } from '../auth/cognito-token-verifier.js';
import {
  getAccountEmailChangesPerHour,
  getAccountPasswordFailuresPerHour,
} from '../config/accounts.config.js';
import { DatabaseService } from '../services/database.service.js';
import {
  AccountSettingsService,
  SETTINGS_ERROR_CODES,
  SettingsRateLimitException,
} from './account-settings.service.js';

const HOUR_SECONDS = 60 * 60;

export interface AccountSecurityLimits {
  emailChangesPerHour: number;
  passwordFailuresPerHour: number;
}

/**
 * Per-account limits on the sensitive settings routes (#116):
 *
 * - Current-password checks: at most `passwordFailuresPerHour` wrong
 *   passwords per account and hour (5 by default), so these routes cannot
 *   guess passwords faster than Cognito's own lockout. Each attempt reserves
 *   one use before Cognito is asked and gives it back when the password is
 *   right, so parallel guesses cannot slip past the limit.
 * - `POST /account/email`: at most `emailChangesPerHour` codes per account
 *   and hour (3 by default), since each one sends an email.
 *
 * The counters are conditional writes with a TTL in the store (DynamoDB:
 * `__limit:account:*` items in the web-sessions table).
 */
@Injectable()
export class AccountSecurityService {
  private readonly limits: AccountSecurityLimits;

  constructor(
    private readonly database: DatabaseService,
    private readonly settings: AccountSettingsService,
    limits?: Partial<AccountSecurityLimits>
  ) {
    this.limits = {
      emailChangesPerHour:
        limits?.emailChangesPerHour ?? getAccountEmailChangesPerHour(),
      passwordFailuresPerHour:
        limits?.passwordFailuresPerHour ?? getAccountPasswordFailuresPerHour(),
    };
  }

  /** Throws 403 `IncorrectPassword` or 429 unless `password` is the caller's. */
  async verifyPassword(
    account: AccountClaims,
    password: string
  ): Promise<void> {
    const allowance = await this.database.takeAccountAllowance({
      action: 'password',
      ownerSub: account.sub,
      max: this.limits.passwordFailuresPerHour,
      windowSeconds: HOUR_SECONDS,
    });
    if (!allowance.allowed) {
      throw new SettingsRateLimitException(
        'Too many wrong passwords. Try again later.',
        allowance.retryAfterSeconds,
        SETTINGS_ERROR_CODES.tooManyPasswordAttempts
      );
    }
    try {
      await this.settings.verifyPassword(account, password);
    } catch (error) {
      // Only a wrong password keeps the use; anything else (Cognito down,
      // its own lockout) says nothing about the guess.
      if (!isIncorrectPassword(error)) {
        await this.database.returnAccountAllowance(allowance.bucket);
      }
      throw error;
    }
    await this.database.returnAccountAllowance(allowance.bucket);
  }

  /** Throws 429 `TooManyEmailChanges` once the hourly allowance is used. */
  async takeEmailChange(account: AccountClaims): Promise<void> {
    const allowance = await this.database.takeAccountAllowance({
      action: 'email-change',
      ownerSub: account.sub,
      max: this.limits.emailChangesPerHour,
      windowSeconds: HOUR_SECONDS,
    });
    if (!allowance.allowed) {
      throw new SettingsRateLimitException(
        'You have asked for several email changes recently. Try again later.',
        allowance.retryAfterSeconds,
        SETTINGS_ERROR_CODES.tooManyEmailChanges
      );
    }
  }
}

function isIncorrectPassword(error: unknown): boolean {
  if (!(error instanceof ForbiddenException)) return false;
  const body = error.getResponse();
  return (
    typeof body === 'object' &&
    (body as { code?: unknown }).code === SETTINGS_ERROR_CODES.incorrectPassword
  );
}
