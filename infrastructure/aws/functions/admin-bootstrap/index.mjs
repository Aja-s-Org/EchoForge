// Cognito post-confirmation trigger (#117): adds an account whose email is
// listed in ADMIN_EMAILS (comma-separated, set from the admin_emails
// Terraform variable) to the admin group when it confirms its email, at
// sign-up or after a password reset. Both prove the user owns the address,
// and the trigger also requires Cognito's `email_verified` to be `true`.
//
// It never fails the confirmation: an error is logged and the account stays
// a normal user, who can be added by hand (infrastructure/aws/README.md).
// Emails are never logged; the logs carry the trigger source, the user's
// sub, whether the email was on the list, and the error's name and message,
// enough to diagnose a misconfiguration. The Node.js runtime ships the AWS
// SDK v3, so this file has no dependencies and Terraform zips it as is.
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

/** Whether the event's email is on the list (the email is never logged). */
export function emailListed(event, emails = adminEmails()) {
  const email = String(event?.request?.userAttributes?.email ?? '')
    .trim()
    .toLowerCase();
  return email !== '' && emails.has(email);
}

/** True when this confirmation should make the account an admin. */
export function shouldPromote(event, emails = adminEmails()) {
  if (!TRIGGERS.has(event?.triggerSource)) return false;
  // Defence in depth: only a verified address can grant the role.
  if (event?.request?.userAttributes?.email_verified !== 'true') return false;
  return emailListed(event, emails);
}

/** What the logs may say about an event: everything but the email. */
function logContext(event, emails) {
  return {
    triggerSource: event?.triggerSource,
    sub: event?.request?.userAttributes?.sub,
    emailVerified: event?.request?.userAttributes?.email_verified === 'true',
    emailListed: emailListed(event, emails),
    listedEmails: emails.size,
  };
}

export async function handler(event, _context, options = {}) {
  const emails = options.emails ?? adminEmails();
  if (!shouldPromote(event, emails)) {
    // A listed email that was not promoted is worth a line in the logs.
    if (emailListed(event, emails)) {
      console.warn(
        `Admin bootstrap skipped a listed account: ${JSON.stringify(logContext(event, emails))}`
      );
    }
    return event;
  }
  const cognito =
    options.client ?? (client ??= new CognitoIdentityProviderClient({}));
  const group = process.env.ADMIN_GROUP || 'admin';
  try {
    await cognito.send(
      new AdminAddUserToGroupCommand({
        UserPoolId: event.userPoolId,
        Username: event.userName,
        GroupName: group,
      })
    );
    console.log(
      `Added a confirmed account to the admin group: ${JSON.stringify(logContext(event, emails))}`
    );
  } catch (error) {
    console.error(
      `Could not add a confirmed account to the admin group: ${JSON.stringify({
        ...logContext(event, emails),
        group,
        error: error?.name ?? 'unknown error',
        message: error?.message ?? String(error),
      })}`
    );
  }
  return event;
}
