# Web sessions

A browser page never receives the `sk_…` API key. Each tab creates its own session, keeps the returned token in memory, and uses it as the tab's identity. Its job list lives in `sessionStorage`, so a reload keeps it and closing the tab clears it.

## 1. Create a session

<span class="method post">POST</span> `/web/session`

```json
{ "turnstileToken": "..." }
```

The token is checked with Cloudflare Turnstile's `siteverify` before anything is issued. A failed check returns `403`.

| Setting                              | Effect                                                                                                                                                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TURNSTILE_SECRET_KEY` unset         | Verification is skipped, with a warning at startup. For local development only                                                                                                                              |
| `WEB_SESSION_REQUIRE_TURNSTILE=true` | A missing Turnstile secret makes this route return `503` instead of skipping the check. This is the Terraform default; the shelved Google Cloud alpha set it to `false` and relied on the rate limits alone |
| `WEB_SESSION_SIGNING_KEY` unset      | Every `/api/web/*` route returns `503`. Other routes keep working                                                                                                                                           |

Response:

```json
{
  "token": "eyJhbGciOiJIUzI1NiJ9...",
  "expiresAt": "2026-11-29T23:15:00.000Z"
}
```

`token` is an HS256 JWT holding `sid` (a random 128-bit session ID), `iat`, `exp` and `maxExp`.

- It lasts `WEB_SESSION_TTL_SECONDS`, 12 hours by default.
- `maxExp` is fixed when the session is created, `WEB_SESSION_MAX_AGE_SECONDS` later (7 days by default).

Per-IP limits read the client address from `X-Forwarded-For`, skipping the `TRUST_PROXY_HOPS` proxies nearest the API: 2 behind CloudFront -> Function URL on AWS (on the shelved Google Cloud deployment, 2 behind a Firebase Hosting rewrite and 1 for Cloud Run alone). On AWS, CloudFront also injects a secret origin header and the API rejects HTTP requests without it, so direct Function URL calls cannot spoof `X-Forwarded-For`. Use the CloudFront/web URL for API-key clients.

Per-IP limits count an IPv4 address by itself and an IPv6 address by its /64 prefix, since one subscriber usually holds a whole /64. An IPv4-mapped IPv6 address (`::ffff:203.0.113.7`) counts as its IPv4 address.

## 2. Refresh the token

<span class="method post">POST</span> `/web/session/refresh`

```json
{ "token": "<web token>" }
```

Returns a new `{ "token", "expiresAt" }` with the **same `sid`**, so the tab keeps access to its own jobs. The token goes in the body of this one route, not in an `Authorization` header.

- A token that expired less than `WEB_SESSION_REFRESH_GRACE_SECONDS` ago (1 hour by default) can still be refreshed.
- A refreshed token never outlives the session's `maxExp`.
- Once the session reaches `maxExp`, or its server-side record is gone, refresh returns `401` and the tab starts a new session.

## 3. Use the token

Send the token on exactly these routes:

- <span class="method post">POST</span> `/voice/request-upload`
- <span class="method post">POST</span> `/voice/clone`
- <span class="method get">GET</span> `/voice/jobs/{jobId}`
- <span class="method get">GET</span> `/voice/results/{jobId}`
- <span class="method get">GET</span> `/voice/results/{jobId}/playback`
- <span class="method get">GET</span> `/voice/credits`

```http
Authorization: Bearer <web token>
```

Ownership follows the `sid`:

- `request-upload` stores the upload under `uploads/<sid>/...` and records the `sid` with it.
- `clone` accepts only a sample uploaded by the same `sid`. Another session's sample returns `404`. The job gets a `webSessionId`.
- `jobs/{jobId}` and `results/{jobId}` return `404`, not `403`, when the job belongs to another session, so a tab can't discover other tabs' jobs.

Every other authenticated route (admin, internal, metrics, `clone-with-upload`) rejects web tokens; use an API key there. The rest of the [clone flow](./clone-a-voice) works unchanged with a web token.

## Limits

Going over a limit returns `429` with a `Retry-After` header.

| Variable                                  | Default | Applies to                                 |
| ----------------------------------------- | ------: | ------------------------------------------ |
| `WEB_SESSION_MAX_ACTIVE_JOBS`             |       2 | Queued or running jobs per session         |
| `WEB_SESSION_MAX_CLONES_PER_HOUR`         |      10 | Clone requests per session in one hour     |
| `WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR` |      20 | Sessions created per client IP in one hour |

Both per-session clone limits are checked in the same store transaction that creates the job, so parallel requests from one tab can't slip past them. `VOICE_JOB_MAX_CONCURRENT` still caps clone tasks across all sessions.

[Admins](./admin#who-is-an-admin) (#117) skip these three limits. A logged-in tab sends its ID token in `X-Account-Token` when it creates a session; an admin's token lifts the per-IP limit, and any other token, valid or not, changes nothing. An admin's clones (with `X-Account-Token`) skip the two per-session limits. `VOICE_JOB_MAX_CONCURRENT` and the GPU caps still apply to admins.

On top of these limits, an anonymous session has [credits](./credits): 5 minutes of audio, shared with every other tab on the same IP that day. A clone that doesn't fit returns `402` (`code: "InsufficientCredits"`). An anonymous session's finished clones are listen-only: `GET /voice/results/{jobId}` returns `403` (`code: "SignUpToDownload"`) until the visitor signs up or logs in and the tab is [claimed](./credits#post-voice-history-claim).
