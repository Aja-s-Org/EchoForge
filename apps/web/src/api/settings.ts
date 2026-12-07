import type { AccountService, CodeDelivery } from './accounts';
import type { ThemePreference } from '../state/theme';

/**
 * The logged-in user's settings (#116). Each call sends the ID token and the
 * access token; the API only ever changes the caller's own account.
 */
function json(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export function updateProfile(
  accounts: AccountService,
  changes: {
    name?: string;
    theme?: ThemePreference;
    /** "Email me when long clones finish" (#120). */
    notifyLongClones?: boolean;
  }
): Promise<void> {
  return accounts.request<void>('/account/profile', json('PATCH', changes), {
    withAccessToken: true,
  });
}

/** Sends a code to `email`; needs the current password (#116). */
export function changeEmail(
  accounts: AccountService,
  email: string,
  currentPassword: string
): Promise<CodeDelivery> {
  return accounts.request<CodeDelivery>(
    '/account/email',
    json('POST', { email, currentPassword }),
    {
      withAccessToken: true,
    }
  );
}

export function verifyEmail(
  accounts: AccountService,
  code: string
): Promise<void> {
  return accounts.request<void>(
    '/account/email/verify',
    json('POST', { code }),
    { withAccessToken: true }
  );
}

/** Deletes the account for good; needs the current password (#116). */
export function deleteAccount(
  accounts: AccountService,
  currentPassword: string
): Promise<void> {
  return accounts.request<void>(
    '/account',
    json('DELETE', { currentPassword }),
    { withAccessToken: true }
  );
}
