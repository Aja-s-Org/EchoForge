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
  changes: { name?: string; theme?: ThemePreference }
): Promise<void> {
  return accounts.request<void>('/account/profile', json('PATCH', changes), {
    withAccessToken: true,
  });
}

export function changeEmail(
  accounts: AccountService,
  email: string
): Promise<CodeDelivery> {
  return accounts.request<CodeDelivery>(
    '/account/email',
    json('POST', { email }),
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

export function deleteAccount(
  accounts: AccountService,
  confirmEmail: string
): Promise<void> {
  return accounts.request<void>('/account', json('DELETE', { confirmEmail }), {
    withAccessToken: true,
  });
}
