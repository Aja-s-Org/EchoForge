import {
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { DatabaseService } from '../services/database.service';
import { RateLimitException } from './rate-limit.exception';
import {
  getTurnstileSecretKey,
  getWebSessionMaxAgeSeconds,
  getWebSessionMaxCreatesPerIpPerHour,
  getWebSessionRefreshGraceSeconds,
  getWebSessionSigningKey,
  getWebSessionTtlSeconds,
  hasUsableSigningKey,
  isTurnstileRequired,
  WEB_SESSION_SID_BYTES,
} from '../config/web-session.config';

const TURNSTILE_SITEVERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const SESSION_ID_PATTERN = /^[a-f0-9]{32}$/;

export interface WebSessionClaims {
  sid: string;
  iat: number;
  exp: number;
  /** Set at creation: no refresh can push `exp` past this (max session age). */
  maxExp: number;
}

export interface IssuedWebSession {
  token: string;
  expiresAt: string;
}

interface JwtHeader {
  alg: string;
  typ?: string;
}

/**
 * Per-browser-tab credentials. The browser never sees the API key: it trades a
 * Turnstile proof for a short-lived HS256 JWT and uses that JWT on only the four
 * routes the page needs (#58). Nothing here reads a cloud-specific secret API;
 * Cloud Run and ECS/Lambda both inject the same plain environment variables.
 */
@Injectable()
export class WebSessionService {
  private readonly logger = new Logger(WebSessionService.name);

  constructor(private readonly databaseService: DatabaseService) {
    if (!hasUsableSigningKey()) {
      this.logger.warn(
        'WEB_SESSION_SIGNING_KEY is missing or shorter than 32 bytes; /api/web/* is disabled',
      );
    }
    if (!getTurnstileSecretKey()) {
      if (isTurnstileRequired()) {
        this.logger.error(
          'TURNSTILE_SECRET_KEY is not set but WEB_SESSION_REQUIRE_TURNSTILE is on; POST /api/web/session returns 503',
        );
      } else {
        this.logger.warn(
          'TURNSTILE_SECRET_KEY is not set; Turnstile verification is skipped (local development only)',
        );
      }
    }
  }

  /** True when the API key is long enough for HS256. */
  get enabled(): boolean {
    return hasUsableSigningKey();
  }

  async createSession(
    turnstileToken: string | undefined,
    clientIp?: string,
  ): Promise<IssuedWebSession> {
    this.assertEnabled();

    const secret = getTurnstileSecretKey();
    if (!secret && isTurnstileRequired()) {
      // Deployed APIs set WEB_SESSION_REQUIRE_TURNSTILE: a missing secret there
      // is a configuration error, never a reason to skip the bot check.
      throw new ServiceUnavailableException(
        'Web sessions are not configured on this deployment',
      );
    }
    if (secret) {
      const verified = await this.verifyTurnstile(secret, turnstileToken, clientIp);
      if (!verified) {
        throw new ForbiddenException('Turnstile verification failed');
      }
    }

    const now = new Date();
    const ttlSeconds = getWebSessionTtlSeconds();
    const sessionId = randomBytes(WEB_SESSION_SID_BYTES).toString('hex');
    const ip = clientIp || 'unknown';
    const created = await this.databaseService.createWebSession({
      sessionId,
      clientIp: ip,
      createdAt: now,
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000),
      rateLimitSince: new Date(now.getTime() - 60 * 60 * 1000),
      maxPerIp: getWebSessionMaxCreatesPerIpPerHour(),
    });
    if (!created) {
      throw new RateLimitException(
        'Too many web sessions created from this IP. Try again later.',
        3600,
      );
    }

    const maxAgeSeconds = Math.max(getWebSessionMaxAgeSeconds(), ttlSeconds);
    return this.issue(
      sessionId,
      now,
      ttlSeconds,
      Math.floor(now.getTime() / 1000) + maxAgeSeconds,
    );
  }

  /**
   * Refresh a token that is still valid or within the configured grace period
   * after expiry, keeping the same session ID so the tab keeps its jobs.
   */
  async refreshSession(token: string): Promise<IssuedWebSession> {
    this.assertEnabled();

    const graceSeconds = getWebSessionRefreshGraceSeconds();
    const claims = this.verifyToken(token, graceSeconds);
    if (!claims) {
      throw new UnauthorizedException('Invalid or expired web session token');
    }

    const now = new Date();
    const nowSeconds = Math.floor(now.getTime() / 1000);
    // maxExp is fixed when the session is created, so refreshing again and
    // again can extend a token only up to the session's maximum age.
    const newExp = Math.min(
      nowSeconds + getWebSessionTtlSeconds(),
      claims.maxExp,
    );
    if (newExp <= nowSeconds) {
      throw new UnauthorizedException('Web session has reached its maximum age');
    }

    const extended = await this.databaseService.refreshWebSession({
      sessionId: claims.sid,
      expiresAt: new Date(newExp * 1000),
      notBefore: new Date(now.getTime() - graceSeconds * 1000),
    });
    if (!extended) {
      throw new UnauthorizedException('Web session is no longer active');
    }

    return this.issue(claims.sid, now, newExp - nowSeconds, claims.maxExp);
  }

  /**
   * Verify a web token for request authentication. Returns null for anything
   * that is not one of our signed, unexpired web-session JWTs.
   */
  verifyToken(token: string, graceSeconds = 0): WebSessionClaims | null {
    if (!this.enabled) return null;

    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [encodedHeader, encodedPayload, encodedSignature] = parts as [
      string,
      string,
      string,
    ];

    const key = getWebSessionSigningKey();
    const expected = createHmac('sha256', key)
      .update(`${encodedHeader}.${encodedPayload}`)
      .digest();
    let actual: Buffer;
    try {
      actual = Buffer.from(encodedSignature, 'base64url');
    } catch {
      return null;
    }
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return null;
    }

    let header: JwtHeader;
    let payload: Partial<WebSessionClaims>;
    try {
      header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8')) as JwtHeader;
      payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as Partial<WebSessionClaims>;
    } catch {
      return null;
    }
    if (header.alg !== 'HS256') return null;
    const { sid, iat, exp, maxExp } = payload;
    if (typeof sid !== 'string' || !SESSION_ID_PATTERN.test(sid)) return null;
    if (
      typeof iat !== 'number' ||
      typeof exp !== 'number' ||
      typeof maxExp !== 'number' ||
      !Number.isInteger(iat) ||
      !Number.isInteger(exp) ||
      !Number.isInteger(maxExp) ||
      maxExp < exp
    ) {
      return null;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (iat > nowSeconds + 60) return null;
    if (exp + graceSeconds < nowSeconds) return null;
    return { sid, iat, exp, maxExp };
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new ServiceUnavailableException(
        'Web sessions are not configured on this deployment',
      );
    }
  }

  private issue(
    sessionId: string,
    now: Date,
    ttlSeconds: number,
    maxExp: number,
  ): IssuedWebSession {
    const iat = Math.floor(now.getTime() / 1000);
    const exp = Math.min(iat + ttlSeconds, maxExp);
    const header = base64UrlJson({ alg: 'HS256', typ: 'JWT' });
    const payload = base64UrlJson({ sid: sessionId, iat, exp, maxExp });
    const signature = createHmac('sha256', getWebSessionSigningKey())
      .update(`${header}.${payload}`)
      .digest('base64url');
    return {
      token: `${header}.${payload}.${signature}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  private async verifyTurnstile(
    secret: string,
    token: string | undefined,
    clientIp?: string,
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
        this.logger.warn(`Turnstile siteverify returned HTTP ${response.status}`);
        return false;
      }
      const result = (await response.json()) as { success?: boolean };
      return result.success === true;
    } catch (error) {
      this.logger.warn(
        `Turnstile verification failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}
