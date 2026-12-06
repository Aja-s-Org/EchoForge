// Cognito post-confirmation trigger (#117): adds an account whose email is
// listed in ADMIN_EMAILS (comma-separated, set from the admin_emails
// Terraform variable) to the admin group when it confirms its email, at
// sign-up or after a password reset. Both prove the user owns the address.
//
// It never fails the confirmation: an error is logged and the account stays
// a normal user, who can be added by hand (infrastructure/aws/README.md).
// Emails are never logged. The Node.js runtime ships the AWS SDK v3, so this
// file has no dependencies and Terraform zips it as is.
import {
  AdminAddUserToGroupCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';

const TRIGGERS = new Set([
  'PostConfirmation_ConfirmSignUp',
  'PostConfirmation_ConfirmForgotPassword',
]);

let client;

/** The listed admin emails, trimmed and lowercased. */
export function adminEmails(raw = process.env.ADMIN_EMAILS ?? '') {
  return new Set(
    raw
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean)
  );
}

/** True when this confirmation should make the account an admin. */
export function shouldPromote(event, emails = adminEmails()) {
  if (!TRIGGERS.has(event?.triggerSource)) return false;
  const email = String(event?.request?.userAttributes?.email ?? '')
    .trim()
    .toLowerCase();
  return email !== '' && emails.has(email);
}

export async function handler(event, _context, options = {}) {
  if (!shouldPromote(event)) return event;
  const cognito =
    options.client ?? (client ??= new CognitoIdentityProviderClient({}));
  try {
    await cognito.send(
      new AdminAddUserToGroupCommand({
        UserPoolId: event.userPoolId,
        Username: event.userName,
        GroupName: process.env.ADMIN_GROUP || 'admin',
      })
    );
    console.log(`Added a confirmed account to the admin group (${event.triggerSource})`);
  } catch (error) {
    console.error(
      `Could not add a confirmed account to the admin group: ${error?.name ?? 'unknown error'}`
    );
  }
  return event;
}
