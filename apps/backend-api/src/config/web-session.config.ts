import { nonNegativeIntegerEnv, positiveIntegerEnv } from './env-number.js';

/** Defaults shared by the web-session service and its tests. */
export const DEFAULT_WEB_SESSION_TTL_SECONDS = 12 * 60 * 60;
export const DEFAULT_WEB_SESSION_REFRESH_GRACE_SECONDS = 60 * 60;
/** No refresh extends a session past this age; the tab must start a new one. */
export const DEFAULT_WEB_SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_WEB_SESSION_MAX_ACTIVE_JOBS = 2;
export const DEFAULT_WEB_SESSION_MAX_CLONES_PER_HOUR = 10;
export const DEFAULT_WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR = 20;

export const WEB_SESSION_SID_BYTES = 16;
export const WEB_SESSION_SIGNING_KEY_MIN_BYTES = 32;

export function getWebSessionTtlSeconds(): number {
  return positiveIntegerEnv('WEB_SESSION_TTL_SECONDS', DEFAULT_WEB_SESSION_TTL_SECONDS);
}

export function getWebSessionRefreshGraceSeconds(): number {
  // 0 is a valid choice: it disables refresh after expiry entirely.
  return nonNegativeIntegerEnv(
    'WEB_SESSION_REFRESH_GRACE_SECONDS',
    DEFAULT_WEB_SESSION_REFRESH_GRACE_SECONDS,
  );
}

export function getWebSessionMaxAgeSeconds(): number {
  return positiveIntegerEnv(
    'WEB_SESSION_MAX_AGE_SECONDS',
    DEFAULT_WEB_SESSION_MAX_AGE_SECONDS,
  );
}

/**
 * Deployed APIs set this so a missing Turnstile secret disables session
 * creation instead of silently skipping the bot check.
 */
export function isTurnstileRequired(): boolean {
  return /^(1|true|yes)$/i.test(
    (process.env['WEB_SESSION_REQUIRE_TURNSTILE'] ?? '').trim(),
  );
}

export function getWebSessionMaxActiveJobs(): number {
  return positiveIntegerEnv(
    'WEB_SESSION_MAX_ACTIVE_JOBS',
    DEFAULT_WEB_SESSION_MAX_ACTIVE_JOBS,
  );
}

export function getWebSessionMaxClonesPerHour(): number {
  return positiveIntegerEnv(
    'WEB_SESSION_MAX_CLONES_PER_HOUR',
    DEFAULT_WEB_SESSION_MAX_CLONES_PER_HOUR,
  );
}

export function getWebSessionMaxCreatesPerIpPerHour(): number {
  return positiveIntegerEnv(
    'WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR',
    DEFAULT_WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR,
  );
}

export function getWebSessionSigningKey(): string {
  return process.env['WEB_SESSION_SIGNING_KEY'] ?? '';
}

export function getTurnstileSecretKey(): string {
  return process.env['TURNSTILE_SECRET_KEY'] ?? '';
}

export function hasUsableSigningKey(): boolean {
  const key = getWebSessionSigningKey();
  return Buffer.byteLength(key, 'utf8') >= WEB_SESSION_SIGNING_KEY_MIN_BYTES;
}
