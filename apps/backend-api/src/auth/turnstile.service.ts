import {
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  getTurnstileSecretKey,
  isTurnstileRequired,
} from '../config/web-session.config';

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
   * check is skipped (local development), unless WEB_SESSION_REQUIRE_TURNSTILE
   * is on, in which case the route answers 503 rather than skipping it.
   *
   * When `expectedAction` is given, a token minted for another widget action
   * (for example the web-session widget) is refused.
   */
  async assertHuman(
    token: string | undefined,
    clientIp?: string,
    expectedAction?: string
  ): Promise<void> {
    const secret = getTurnstileSecretKey();
    if (!secret) {
      if (isTurnstileRequired()) {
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
