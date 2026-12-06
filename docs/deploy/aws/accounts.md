# AWS accounts

`infrastructure/aws/cognito.tf` creates the user pool behind [API › Accounts](/api/accounts): one Cognito user pool on the **Lite** tier and one confidential app client. Terraform passes the pool ID, client ID and client secret to the API Lambda as `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID` and `COGNITO_CLIENT_SECRET`. The web build needs no new settings: the browser only calls `/api/auth/*`.

## Cost

- Lite and Essentials are free up to 10,000 monthly active users; Lite costs less per user after that. Nothing runs when nobody signs in.
- Emails use Cognito's built-in sender (`COGNITO_DEFAULT`): free, about 50 emails a day for the pool. When that becomes too few, switch to SES, which needs production access from AWS.
- The client secret is a Lambda environment variable (encrypted at rest), like `CLOUDFRONT_ORIGIN_VERIFY`, rather than a Secrets Manager secret with a monthly fee.
- No WAF: Turnstile is the bot check, and it needs the same Turnstile secret as web sessions (see [AWS web sessions](/deploy/aws/web-sessions#turnstile)). Until that secret is stored, the account routes return `503`, independently of `web_session_require_turnstile`.

## Settings

| Variable                              | Default | Notes                                                                                                    |
| ------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `cognito_id_token_validity_minutes`   | `15`    | How long an ID token works, including after logout (the API keeps no session store)                      |
| `cognito_refresh_token_validity_days` | `3`     | How long a login lasts                                                                                   |
| `cognito_deletion_protection`         | `true`  | Deleting the pool deletes every account. Set `false` and apply before a [teardown](/deploy/aws/teardown) |

Outputs: `cognito_user_pool_id` and `cognito_web_client_id`. The client secret is not an output.

## Clone history

[Clone history](/api/history) adds one global secondary index to the jobs table, `ownerSub-createdAt-index` (partition key `ownerSub`, sort key `createdAt`, projection `ALL`), and the two attribute definitions it needs. On the on-demand table this is an in-place `UpdateTable`: the plan shows `aws_dynamodb_table.voice_jobs` as **update in-place**, never as a replacement. If a plan ever says `must be replaced`, stop: replacing the table would drop every job record.

DynamoDB builds the index in the background after the apply (minutes for a table this size); until it is `ACTIVE`, `GET /api/voice/history` fails. Only jobs with an `ownerSub` enter the index, so anonymous clones add nothing to it. Owned records live 30 days instead of one; at a few hundred bytes to a few KB each, the extra storage is negligible. The API role already has `dynamodb:Query` on `index/*`, and the deploy role's PowerUserAccess covers the table change.

Deleting a clone from the history removes its result files, so the API's `echoforge-storage-api` policy grants `s3:DeleteObject` on the samples bucket's `voice_results/*` (the final audio and the split-clone parts) and nothing else. The API does not delete uploaded voice samples; the bucket's one-day lifecycle rule removes them. Without this permission, deleting any completed clone returns `503`.

## Settings and the theme attribute

The [settings](/api/accounts#settings) routes add one custom attribute to the user pool, `custom:theme` (a mutable string of 1 to 16 characters), and let the app client read and write it.

- Cognito only lets a pool's schema grow. Adding a custom attribute is an in-place `AddCustomAttributes` call: the plan shows `aws_cognito_user_pool.accounts` as **update in-place**. Changing or removing a `schema` block is refused by Cognito, and the only way around it is a new pool, which deletes every account. If a plan ever says `must be replaced`, stop.
- The app client's read and write attributes are updated in place (`UpdateUserPoolClient`); its ID and secret stay the same.
- Changing the email keeps the old one until the new one is confirmed (`attributes_require_verification_before_update = ["email"]`, set since #114).
- The settings routes call Cognito with the user's own access token, so the API role needs no `cognito-idp` permissions. The current-password check on email changes and deletion uses the app client's existing `ALLOW_USER_PASSWORD_AUTH` flow with its secret, as log-in does, so neither the app client nor IAM changes for it.
- The per-account limits on those routes (`ACCOUNT_EMAIL_CHANGES_PER_HOUR`, default 3, and `ACCOUNT_PASSWORD_FAILURES_PER_HOUR`, default 5) are counter items in the web-sessions table, which the API role can already update and which already has TTL on `expiresAt`. Set the variables on the Lambda only to change the defaults.
- Deleting an account deletes the user's result files, which needs `s3:DeleteObject` on the samples bucket for the API role, as for [clone history](/api/history) deletes.

## Checking a deploy

After a release, on the deployed site:

1. Sign up with a real address, receive the code, confirm, log in and log out.
2. Use **Forgot your password?** and reset it with the emailed code.
3. Optionally confirm a request without a Turnstile token is refused: `POST /api/auth/log-in` with only `email` and `password` returns `403`.
4. While logged in, start a clone, then open **History**: the clone is listed, its download works once it finishes, and **Delete** removes it. Log out and open `#/history`: you are sent to log in.
5. Start a clone while logged out and check it does not appear in anyone's history.
6. In **Settings**, change the display name (the header shows it) and the theme, then log in on another browser: the theme follows.
7. Change the email: before entering the code the old email still logs in and the new one does not; after it, the reverse.
8. Delete a test account: you are logged out, its clones are gone from S3 and DynamoDB, and the same email can sign up again.

Users can be listed, disabled or deleted in the Cognito console, or with `aws cognito-idp admin-*` commands.
