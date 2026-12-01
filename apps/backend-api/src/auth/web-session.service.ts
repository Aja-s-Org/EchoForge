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
  getWebSessionMaxCreatesPerIpPerHour,
  getWebSessionRefreshGraceSeconds,
  getWebSessionSigningKey,
  getWebSessionTtlSeconds,
  hasUsableSigningKey,
  WEB_SESSION_SID_BYTES,
} from '../config/web-session.config';

const TURNSTILE_SITEVERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const SESSION_ID_PATTERN = /^[a-f0-9]{32}$/;

export interface WebSessionClaims {
  sid: string;
  iat: number;
  exp: number;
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
      this.logger.warn(
        'TURNSTILE_SECRET_KEY is not set; Turnstile verification is skipped (local development only)',
      );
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

    return this.issue(sessionId, now, ttlSeconds);
  }

  /**
   * Refresh a token that is still valid or within the configured grace period
   * after expiry, keeping the same session ID so the tab keeps its jobs.
   */
  async refreshSession(token: string): Promise<IssuedWebSession> {
    this.assertEnabled();

    const claims = this.verifyToken(
      token,
      getWebSessionRefreshGraceSeconds(),
    );
    if (!claims) {
      throw new UnauthorizedException('Invalid or expired web session token');
    }

    return this.issue(claims.sid, new Date(), getWebSessionTtlSeconds());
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
    const { sid, iat, exp } = payload;
    if (typeof sid !== 'string' || !SESSION_ID_PATTERN.test(sid)) return null;
    if (
      typeof iat !== 'number' ||
      typeof exp !== 'number' ||
      !Number.isInteger(iat) ||
      !Number.isInteger(exp)
    ) {
      return null;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (iat > nowSeconds + 60) return null;
    if (exp + graceSeconds < nowSeconds) return null;
    return { sid, iat, exp };
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new ServiceUnavailableException(
        'Web sessions are not configured on this deployment',
      );
    }
  }

  private issue(sessionId: string, now: Date, ttlSeconds: number): IssuedWebSession {
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + ttlSeconds;
    const header = base64UrlJson({ alg: 'HS256', typ: 'JWT' });
    const payload = base64UrlJson({ sid: sessionId, iat, exp });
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
