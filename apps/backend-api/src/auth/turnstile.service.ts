import {
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { getTurnstileSecretKey } from '../config/web-session.config.js';

const TURNSTILE_SITEVERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';

interface SiteverifyResult {
  success?: boolean;
  action?: string;
}

/**
 * Cloudflare Turnstile server-side check, shared by web sessions (#62) and the
 * account routes (#114). The secret comes from the same TURNSTILE_SECRET_KEY
 * environment variable on every cloud (Secrets Manager on AWS).
 */
@Injectable()
export class TurnstileService {
  private readonly logger = new Logger(TurnstileService.name);

  /**
   * Throws unless the token passes siteverify. With no secret configured the
   * route answers 503 when `required` is true, and skips the check otherwise
   * (local development only). Callers pass their own rule for `required`:
   * the account routes use ACCOUNTS_REQUIRE_TURNSTILE, which defaults to on.
   *
   * When `expectedAction` is given, a token minted for another widget action
   * (for example the web-session widget) is refused.
   */
  async assertHuman(
    token: string | undefined,
    options: { clientIp?: string; expectedAction?: string; required: boolean }
  ): Promise<void> {
    const { clientIp, expectedAction, required } = options;
    const secret = getTurnstileSecretKey();
    if (!secret) {
      if (required) {
        throw new ServiceUnavailableException(
          'The bot check is not configured on this deployment'
        );
      }
      return;
    }
    if (!(await this.verify(secret, token, clientIp, expectedAction))) {
      throw new ForbiddenException('Turnstile verification failed');
    }
  }

  async verify(
    secret: string,
    token: string | undefined,
    clientIp?: string,
    expectedAction?: string
  ): Promise<boolean> {
    if (!token) return false;
    try {
      const body = new URLSearchParams({ secret, response: token });
      if (clientIp) body.set('remoteip', clientIp);
      const response = await fetch(TURNSTILE_SITEVERIFY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
      if (!response.ok) {
        this.logger.warn(
          `Turnstile siteverify returned HTTP ${response.status}`
        );
        return false;
      }
      const result = (await response.json()) as SiteverifyResult;
      if (result.success !== true) return false;
      if (expectedAction && result.action !== expectedAction) {
        this.logger.warn('Turnstile token was issued for a different action');
        return false;
      }
      return true;
    } catch (error) {
      this.logger.warn(
        `Turnstile verification failed: ${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    }
  }
}
