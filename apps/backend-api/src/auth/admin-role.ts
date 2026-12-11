import type { AccountClaims } from './cognito-token-verifier.js';

/**
 * The Cognito group whose members are admins (#117), created in
 * infrastructure/aws/cognito.tf. Membership arrives in the verified ID
 * token's `cognito:groups` claim, so the role is stateless: there is no role
 * table, and a change takes effect at the user's next log-in or token refresh.
 */
export const ADMIN_GROUP = 'admin';

/** The role name `RolesGuard` checks for on the admin routes. */
export const ADMIN_ROLE = 'admin';

/**
 * Permissions an admin account holds on `/voice/admin/*`: only what the web
 * app's System tab calls (metrics, queue-stats, alerts, and performance),
 * which return counts, never job text. `/voice/admin/jobs` needs
 * `voice.list` and returns raw jobs with transcripts, session IDs and S3
 * keys, so it stays for `sk_` service keys: an admin account gets 403 there.
 */
export const ADMIN_ACCOUNT_PERMISSIONS = ['voice.monitor'] as const;

/**
 * The one place that decides whether a caller is an admin (#117). Pass the
 * claims of a verified Cognito ID token (`request.user.account`); anything
 * else, including no account at all, is not an admin.
 *
 * Every admin exemption goes through this helper: unlimited credits, the
 * per-tab and per-IP web-session limits, and (#119) the voice-consent
 * attestation. API-key callers are never admins here: their exemptions are
 * decided by their key, not by this check.
 */
export function isAdmin(
  claims: Pick<AccountClaims, 'groups'> | null | undefined
): boolean {
  return Boolean(claims?.groups?.includes(ADMIN_GROUP));
}
