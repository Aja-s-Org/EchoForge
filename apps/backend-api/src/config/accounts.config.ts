/**
 * User accounts (#114): a Cognito user pool and one confidential app client.
 * All three values are plain environment variables set by Terraform on the API
 * Lambda. Without them the /api/auth/* routes answer 503 and the account guard
 * refuses every token, while anonymous web sessions and API keys keep working.
 */
export interface CognitoConfig {
  region: string;
  userPoolId: string;
  clientId: string;
  clientSecret: string;
}

/** Cognito user pool IDs look like `us-west-2_AbC123xyZ`. */
const USER_POOL_ID_PATTERN = /^([a-z]{2}(?:-[a-z]+)+-\d)_[0-9A-Za-z]+$/;

/**
 * The account routes fail closed: with no Turnstile secret they answer 503.
 * Only `ACCOUNTS_REQUIRE_TURNSTILE=false` (local development and tests)
 * skips the check. This is deliberately separate from
 * WEB_SESSION_REQUIRE_TURNSTILE, so relaxing web sessions never opens
 * sign-up, log-in or password resets to bots.
 */
export function isAccountsTurnstileRequired(): boolean {
  const raw = (process.env['ACCOUNTS_REQUIRE_TURNSTILE'] ?? '').trim();
  return !/^(0|false|no|off)$/i.test(raw);
}

export function getCognitoConfig(): CognitoConfig | undefined {
  const userPoolId = (process.env['COGNITO_USER_POOL_ID'] ?? '').trim();
  const clientId = (process.env['COGNITO_CLIENT_ID'] ?? '').trim();
  const clientSecret = process.env['COGNITO_CLIENT_SECRET'] ?? '';
  const match = USER_POOL_ID_PATTERN.exec(userPoolId);
  if (!match?.[1] || !clientId || !clientSecret) return undefined;
  return { region: match[1], userPoolId, clientId, clientSecret };
}

/** Settings limits per account and hour (#116); see docs/api/accounts.md. */
export const DEFAULT_ACCOUNT_EMAIL_CHANGES_PER_HOUR = 3;
export const DEFAULT_ACCOUNT_PASSWORD_FAILURES_PER_HOUR = 5;

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim();
  if (raw === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** `POST /account/email` requests (each sends an email) per account and hour. */
export function getAccountEmailChangesPerHour(): number {
  return positiveIntegerEnv(
    'ACCOUNT_EMAIL_CHANGES_PER_HOUR',
    DEFAULT_ACCOUNT_EMAIL_CHANGES_PER_HOUR
  );
}

/** Wrong current passwords on the settings routes per account and hour. */
export function getAccountPasswordFailuresPerHour(): number {
  return positiveIntegerEnv(
    'ACCOUNT_PASSWORD_FAILURES_PER_HOUR',
    DEFAULT_ACCOUNT_PASSWORD_FAILURES_PER_HOUR
  );
}
