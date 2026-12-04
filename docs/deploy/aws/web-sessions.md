# AWS web sessions

Browser tabs get short-lived web-session tokens from `POST /api/web/session`. The browser never holds the long-lived API key. The general flow is documented in [API › Web sessions](/api/web-sessions).

## Secrets and runtime configuration

| Environment variable | Default / source | Notes |
| --- | --- | --- |
| `WEB_SESSION_SIGNING_KEY` | Secrets Manager `<app_name>-web-session-signing-key` | Required. At least 32 random bytes; without it `/api/web/*` returns `503`. |
| `TURNSTILE_SECRET_KEY` | Secrets Manager `<app_name>-turnstile-secret-key` | Optional until Turnstile is required. Added out of band. |
| `WEB_SESSION_REQUIRE_TURNSTILE` | `true` (Terraform default) | When true and no Turnstile secret is available, session creation returns `503`. |
| `ECHOFORGE_API_KEYS` | Secrets Manager `<app_name>-api-keys` | Comma-separated accepted API keys. Terraform manages the initial version; rotate by adding secret versions. |
| `TRUST_PROXY_HOPS` | `2` | CloudFront and the Function URL add two hops before Lambda. |
| `CLOUDFRONT_ORIGIN_VERIFY` | random Terraform-managed value | CloudFront injects `x-cloudfront-origin-verify` on `/api/*`; the API rejects HTTP requests missing it. |

## Origin verification

The CloudFront `/api/*` behavior forwards requests to the Lambda Function URL and injects a secret `x-cloudfront-origin-verify` header. The API rejects direct Function URL HTTP requests that do not carry the expected value.

This matters for web-session rate limiting: without origin verification, a caller could reach the Function URL directly and spoof forwarding headers. With verification enabled, API-key clients and Postman requests should use the CloudFront/web URL (`terraform output web_url`), not the raw Function URL.

## Turnstile

To enable Turnstile:

```bash
aws secretsmanager put-secret-value --region us-west-2 \
  --secret-id <app_name>/turnstile-secret-key --secret-string file://turnstile.txt
gh variable set TURNSTILE_SITE_KEY --body <site-key>
```

The secret value is read by the API at runtime; the site key must be present in web builds so the browser sends a Turnstile token.

## Limits

Terraform exposes web-session limits as variables and passes them to the API:

- `WEB_SESSION_TTL_SECONDS`
- `WEB_SESSION_MAX_AGE_SECONDS`
- `WEB_SESSION_REFRESH_GRACE_SECONDS`
- `WEB_SESSION_MAX_ACTIVE_JOBS`
- `WEB_SESSION_MAX_CLONES_PER_HOUR`
- `WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR`

Use the defaults unless you have a measured abuse/cost reason to change them. Keep Turnstile enabled before exposing the public web app broadly.
