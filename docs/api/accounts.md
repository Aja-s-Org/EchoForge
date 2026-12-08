# Accounts

People can create an account with an email address and a password. Accounts live in an Amazon Cognito user pool; the API is the only thing that talks to it. Cloning without an account keeps working exactly as before: anonymous [web sessions](/api/web-sessions) and API keys are not affected by accounts.

Accounts are AWS only. Without the `COGNITO_*` [variables](/api/configuration#accounts), every `/api/auth/*` route returns `503`.

## How it fits together

- The browser posts the account forms to `/api/auth/*`. It never calls Cognito directly.
- Routes that create an account, try a password or send an email (sign up, log in, forgot password and resend code) check a [Turnstile](https://developers.cloudflare.com/turnstile/) token first, with the same secret as web sessions. Each form has its own widget action, and the API refuses a token minted for a different form.
- The Cognito app client has a secret that only the API holds. Cognito refuses sign-up, log-in and reset calls without a hash of that secret, so nobody can skip Turnstile by calling Cognito themselves.
- After login the browser holds a Cognito **ID token** (15 minutes by default, refreshed in the background a minute before it expires) and a refresh token (3 days by default; after that the user logs in again). Requests for a logged-in user send `Authorization: Bearer <ID token>`; the clone route, whose `Authorization` header holds the web token, takes it as `X-Account-Token` instead (see [below](#clones-while-logged-in)).
- The API verifies ID tokens without any session store: signature against the pool's public keys (JWKS), expiry, issuer (the pool), audience (the app client) and `token_use: id`. A token from another pool, an expired or edited token, or an access token is refused.
- Logging out revokes the refresh token. An ID token that was already issued keeps working until it expires, because nothing is stored to check it against.

## Routes

All bodies are JSON. The account routes fail closed: with no Turnstile secret they return `503`, whatever `WEB_SESSION_REQUIRE_TURNSTILE` says. `turnstileToken` can be left out only in local development with `ACCOUNTS_REQUIRE_TURNSTILE=false` and no secret.

| Route                            | Body                                                            | Success                                                       |
| -------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------- |
| `POST /api/auth/sign-up`         | `email`, `password`, `displayName` (optional), `turnstileToken` | `200 { destination }`; a 6-digit code is emailed              |
| `POST /api/auth/confirm`         | `email`, `code`                                                 | `204`                                                         |
| `POST /api/auth/resend-code`     | `email`, `turnstileToken`                                       | `200 { destination }`                                         |
| `POST /api/auth/log-in`          | `email`, `password`, `turnstileToken`                           | `200 { idToken, accessToken, refreshToken, expiresAt, user }` |
| `POST /api/auth/refresh`         | `refreshToken`, `username` (`user.username` from log-in)        | `200 { idToken, accessToken, expiresAt, user }`               |
| `POST /api/auth/forgot-password` | `email`, `turnstileToken`                                       | `200 { destination }`                                         |
| `POST /api/auth/reset-password`  | `email`, `code`, `password`                                     | `204`                                                         |
| `POST /api/auth/log-out`         | `refreshToken`                                                  | `204`, always                                                 |
| `GET /api/auth/me`               | header `Authorization: Bearer <ID token>`                       | `200 { sub, email, name, theme, notifyLongClones, admin }`    |

`user` carries `sub`, `username`, `email`, `name` and `theme` (the saved [theme](#settings), when there is one), `notifyLongClones` ([clone-finished emails](#clone-finished-emails), `false` only when the user turned them off), and `admin: true` for a member of the `admin` group ([admins](./admin#who-is-an-admin), #117). `/auth/me` always returns `admin`, `true` or `false`, and `notifyLongClones`. `accessToken` lasts as long as the ID token and is only sent to the [settings](#settings) routes.

Errors use the usual `{ statusCode, message }` body, with a message that can be shown as it is:

| Status | When                                                                                                                                    |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | Invalid input, a wrong or expired code, or a password that doesn't meet the policy (the message names the rule)                         |
| `401`  | Wrong email or password, an ended login on refresh, or a missing or invalid ID token on `/auth/me`                                      |
| `403`  | Turnstile failed. Also an unconfirmed email (`code: "UserNotConfirmed"`) or a required password reset (`code: "PasswordResetRequired"`) |
| `409`  | An account with this email already exists                                                                                               |
| `429`  | Too many attempts; Cognito's own limits                                                                                                 |
| `503`  | Accounts or Turnstile are not configured, or Cognito could not send the email                                                           |

## Passwords and email

- At least 8 characters, with an uppercase letter, a lowercase letter and a number.
- Codes come from Cognito's built-in email sender by default. It allows about 50 emails a day for the whole account. A deploy can send them through Amazon SES instead ([AWS clone-finished emails › Cognito's own emails](/deploy/aws/notifications#cognito-s-own-emails), #147); the API does not change.
- Log-in and forgot password answer the same for an unknown email as for a wrong password, so they don't reveal who has an account. Sign-up does say that an email is taken.

## Settings {#settings}

A logged-in user can change their display name, email, theme and [clone-finished emails](#clone-finished-emails), and delete their account. Every settings route needs two headers for the same user:

- `Authorization: Bearer <ID token>`: who is calling, verified as on every account route.
- `X-Account-Access-Token: <access token>`: the bare Cognito access token from log-in or refresh. The API checks its signature, expiry, issuer, client and `token_use: access`, and refuses it unless its `sub` matches the ID token's.

The API then calls Cognito with that access token (`UpdateUserAttributes`, `VerifyUserAttribute`, `DeleteUser`), so Cognito itself only ever changes the caller's account. No route takes an account ID, so there is no way to point one at someone else.

| Route                            | Body                                                                                                                                | Success                                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `PATCH /api/account/profile`     | Any of `name` (up to 64 characters; `""` removes it), `theme` (`light`, `dark` or `system`), `notifyLongClones` (`true` or `false`) | `204`                                                 |
| `POST /api/account/email`        | `email`, `currentPassword`                                                                                                          | `200 { destination }`; a code goes to the new address |
| `POST /api/account/email/verify` | `code`                                                                                                                              | `204`                                                 |
| `DELETE /api/account`            | `currentPassword`                                                                                                                   | `204`                                                 |

The ID token carries `name`, `email`, `custom:theme` and `custom:notify_long`, so after a change the web app refreshes its tokens to show the new values. A name, a theme and `notifyLongClones` sent together are saved in one Cognito call. Removing the name (`""`) is a separate call that runs first; if the rest then fails, the error has `code: "ProfilePartiallySaved"`, and sending the same request again is harmless.

### Clone-finished emails {#clone-finished-emails}

A clone estimated over 5 minutes (`VOICE_NOTIFY_MIN_SECONDS`, see [configuration](./configuration#clone-finished-emails)) can finish long after the user stopped watching. At the current default estimate (110 seconds plus 0.45 seconds per character), that is about 423 Latin characters and up. When a signed-in user's long clone completes or fails, the API emails them at most once (#120):

- whether the clone completed or failed;
- a link to it on the [History page](./history), `<site>/#/history/<jobId>`, never a file link: the page signs a fresh download for the signed-in owner, so a forwarded email gives nobody else the audio;
- for a completed clone, when the audio is deleted: 24 hours after it finished.

The email never contains the clone's text. It goes to the account's verified email, read from Cognito (`AdminGetUser`) when the clone finishes, so a changed email is used straight away.

Who gets one: only clones with an owner (`ownerSub`) whose estimate (`estimatedTime`) was over the threshold, from an enabled account with the setting on. Anonymous clones, API-key clones and admins' clones (`voiceConsentExempt: "admin"`) never get one, nor do clones cancelled when an admin disabled the account.

**The setting.** `notifyLongClones` on `PATCH /api/account/profile` is stored as the Cognito custom attribute `custom:notify_long` (`on` or `off`). It is on by default: an account that never changed it, including every account made before #120, gets the emails. **Email me when long clones finish** on the settings page changes it.

**At most once.** On AWS the jobs table's DynamoDB Stream triggers the email for every move into `completed` or `failed`, whoever wrote it: a worker event, the sweep, or a worker's own fallback write. Locally, and with the in-memory store, the API sends it straight after its own write. Before sending, the API claims the email with a conditional write on the job: `notifiedAt` is set only if the job has none. A redelivered stream record or a replayed event finds the claim and sends nothing. If the send then fails clearly before SES took the message (throttling, a 5xx answer), the claim is removed again and the stream retries, which sends it then. After a timeout or a dropped connection SES may already have sent it, so the claim stays and nothing retries: a missed email rather than a duplicate. A permanent failure (SES refusing the address) keeps the claim and is logged, not retried, so one email is missed rather than a stream stuck on it. Only an address Cognito marks verified (`email_verified` is `true`) gets an email. See [AWS › At most one email](/deploy/aws/notifications#at-most-one-email).

Emails use Amazon SES; [deploying them](/deploy/aws/notifications) takes a verified sender and SES production access.

**The current password.** Changing the email and deleting the account need the current password, so a stolen or left-open login cannot take over or delete the account. The API checks it with the same Cognito call as log-in (`InitiateAuth`, `USER_PASSWORD_AUTH` with the client's `SECRET_HASH`), using the username from the verified ID token, and refuses unless Cognito authenticated the same `sub`. The tokens that call returns are revoked and never sent back. The password is never logged, and validation errors name the field, never the value. Verifying the code (`email/verify`) does not ask again.

**Limits.** Per account and hour (fixed windows starting on the hour):

- 5 wrong passwords on these routes (`ACCOUNT_PASSWORD_FAILURES_PER_HOUR`). After that the API answers `429` (`code: "TooManyPasswordAttempts"`) without asking Cognito, so these routes cannot guess passwords faster than Cognito's own lockout. A correct password does not count.
- 3 `POST /api/account/email` requests (`ACCOUNT_EMAIL_CHANGES_PER_HOUR`), each of which sends an email; then `429` (`code: "TooManyEmailChanges"`). A wrong password is refused before this count.

Both answer with `Retry-After` (seconds until the window ends). The counters are conditional `ADD` writes on `__limit:account:*` items in the web-sessions table, next to the per-IP session limits, and DynamoDB TTL removes them an hour after their window. There is no Turnstile check on the settings routes: the caller is already logged in, and these limits cover the routes that send email or check a password.

**Changing the email.** The new address only takes over once its code is confirmed. Until then the account keeps the old email, which still logs in, and the new one does not. After `email/verify` succeeds, only the new email logs in. Asking again (**Resend code** in the web app, which asks for the password again) sends a new code; the codes come out of the same daily email allowance as sign-up.

Errors:

| Status | When                                                                                                                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`  | Invalid input, or a wrong or expired code                                                                                                                                                       |
| `401`  | Missing or invalid ID token; access token missing, invalid, expired, revoked or for another user                                                                                                |
| `403`  | Wrong current password (`code: "IncorrectPassword"`), or a password reset is required (`code: "PasswordResetRequired"`)                                                                         |
| `409`  | The new email belongs to another account, or (deletion) a clone is still running or clones kept being added                                                                                     |
| `429`  | Too many wrong passwords (`code: "TooManyPasswordAttempts"`, also when Cognito locks the user out for a while), too many email changes (`code: "TooManyEmailChanges"`), or Cognito's own limits |
| `503`  | Accounts are not configured, Cognito could not send the email, or (deletion) a file could not be deleted                                                                                        |

### Deleting an account {#delete-account}

`DELETE /api/account` is permanent. In order:

1. The current password must be right, and none of the account's clones may still be queued or running (`409`: wait for it to finish). Nothing is deleted before these checks pass.
2. Every job the account owns is deleted the same way as [deleting a history entry](./history#delete-voice-history-jobid): its result and part files first, then the record.
3. Just before the user is deleted, the owned jobs are listed again, and step 2 runs for any clone another tab added meanwhile (a running one gets the same `409`). If new clones still appear after 5 rounds, the API answers `409` without deleting the user; trying again finishes the job.
4. The account's [credit balances](./credits) for today and yesterday (UTC) are deleted. Older ones only hold a day's count and expire on their own a few days later. A balance still reserved by a clone that is just settling gets the same `409`.
5. The Cognito user is deleted. Its refresh tokens stop working and the email can sign up again straight away.

The Cognito user goes last so a failure part way is safe to retry: until then the user can still log in and try again, jobs already deleted are no longer listed, and a user that is already gone counts as deleted. Voice samples are not tied to the account; they expire with the bucket's 1-day rule. The web app logs out afterwards and forgets the tab's own list of clones.

One window remains: ID tokens are checked statelessly, so one issued before the deletion stays valid for up to 15 minutes afterwards, and the owner index is eventually consistent. A clone started with such a token, or one the index had not listed yet, can still be recorded for the deleted account. Nobody can list it, and its record expires with the jobs table's 30-day TTL.

## In the web app

The pages are at `#/sign-up`, `#/confirm`, `#/log-in`, `#/forgot-password` and `#/settings`; logged out, the header has **Settings**, **Log in** and **Sign up**; logged in, it ends with the account name (first letter capitalised for display), which opens a menu with **History**, **Settings**, **Admin** for admins, and **Log out**. See [Account menu](/components/web-app). The login is kept in `localStorage`, so it lasts across tabs until logout.

The theme (light, dark, or follow the system, the default) is on the settings page for everyone. It applies at once and is kept in `localStorage` (`echoforge.theme`). For a logged-in user it is also saved as the `custom:theme` attribute; logging in on another browser applies the saved theme. Saves go one at a time and only the newest choice is sent next, so quick changes always leave the account on the last one. A small script in `index.html` sets the theme before the page paints, so light mode never flashes dark.

For a logged-in user the settings page also has **Email me when long clones finish** ([clone-finished emails](#clone-finished-emails)), ticked by default. Changing it saves straight away; if the save fails the box goes back and the page says why. The email's link opens `#/history/<jobId>`, which highlights that clone in the history. A logged-out visitor is sent to log in first and comes back to the clone afterwards (`sessionStorage`, `echoforge.returnTo`).

The change-email form and the delete confirmation ask for the current password, which is cleared from the form after each attempt. The code step of an email change survives a reload of the tab (`sessionStorage`, `echoforge.pendingEmailChange`) and has a **Resend code** action.

## Clones while logged in

The cloning form still runs on the tab's anonymous web session, with the same limits. When someone is logged in, `POST /api/voice/clone` also carries their ID token in an `X-Account-Token` header, and the API records the account as the job's owner. Owned clones appear in the [clone history](./history) and keep their record for 30 days instead of 24 hours; result audio still expires after 24 hours.

The ID token gets its own header because `Authorization` already holds the web token on that route, and the web session is what the per-tab limits are counted against. A missing header means an anonymous clone; an invalid or expired token is refused with `401` (`code: "AccountTokenInvalid"`) so a logged-in user's clone never silently misses their history. API keys ignore the header.

The same header goes on `GET /voice/jobs/:jobId`, `GET /voice/results/:jobId` and `GET /voice/credits`, so the account's own clones come back downloadable and the balance shown is the account's 15 minutes a day. These reads refresh a refused login once and retry, like the clone route. See [Credits](./credits).

Right after logging in, and on each load while logged in, the web app [claims](./credits#post-voice-history-claim) the tab's anonymous clones for the account. They join the history, their downloads unlock, and the minutes they used count towards today's allowance.
