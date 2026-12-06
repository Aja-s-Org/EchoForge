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

| Route                            | Body                                                            | Success                                          |
| -------------------------------- | --------------------------------------------------------------- | ------------------------------------------------ |
| `POST /api/auth/sign-up`         | `email`, `password`, `displayName` (optional), `turnstileToken` | `200 { destination }`; a 6-digit code is emailed |
| `POST /api/auth/confirm`         | `email`, `code`                                                 | `204`                                            |
| `POST /api/auth/resend-code`     | `email`, `turnstileToken`                                       | `200 { destination }`                            |
| `POST /api/auth/log-in`          | `email`, `password`, `turnstileToken`                           | `200 { idToken, refreshToken, expiresAt, user }` |
| `POST /api/auth/refresh`         | `refreshToken`, `username` (`user.username` from log-in)        | `200 { idToken, expiresAt, user }`               |
| `POST /api/auth/forgot-password` | `email`, `turnstileToken`                                       | `200 { destination }`                            |
| `POST /api/auth/reset-password`  | `email`, `code`, `password`                                     | `204`                                            |
| `POST /api/auth/log-out`         | `refreshToken`                                                  | `204`, always                                    |
| `GET /api/auth/me`               | header `Authorization: Bearer <ID token>`                       | `200 { sub, email, name }`                       |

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
- Codes come from Cognito's built-in email sender. It allows about 50 emails a day for the whole pool, which is enough for now; SES is a later change.
- Log-in and forgot password answer the same for an unknown email as for a wrong password, so they don't reveal who has an account. Sign-up does say that an email is taken.

## In the web app

The pages are at `#/sign-up`, `#/confirm`, `#/log-in` and `#/forgot-password`; the header has the log-in, sign-up and log-out buttons, and **History** when logged in. The login is kept in `localStorage`, so it lasts across tabs until logout.

## Clones while logged in

The cloning form still runs on the tab's anonymous web session, with the same limits. When someone is logged in, `POST /api/voice/clone` also carries their ID token in an `X-Account-Token` header, and the API records the account as the job's owner. Owned clones appear in the [clone history](./history) and keep their record for 30 days instead of 24 hours; result audio still expires after 24 hours.

The ID token gets its own header because `Authorization` already holds the web token on that route, and the web session is what the per-tab limits are counted against. A missing header means an anonymous clone; an invalid or expired token is refused with `401` (`code: "AccountTokenInvalid"`) so a logged-in user's clone never silently misses their history. API keys ignore the header.

The same header goes on `GET /voice/jobs/:jobId`, `GET /voice/results/:jobId` and `GET /voice/credits`, so the account's own clones come back downloadable and the balance shown is the account's 15 minutes a day. These reads refresh a refused login once and retry, like the clone route. See [Credits](./credits).

Right after logging in, and on each load while logged in, the web app [claims](./credits#post-voice-history-claim) the tab's anonymous clones for the account. They join the history, their downloads unlock, and the minutes they used count towards today's allowance.
