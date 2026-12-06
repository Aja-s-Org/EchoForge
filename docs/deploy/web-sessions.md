# Web sessions on Google Cloud

::: warning Shelved
The Google Cloud deployment is shelved as of 2026-12-06. It isn't maintained or tested, and may fall behind AWS: accounts, credits and the Chatterbox model will be AWS-only. AWS is the supported deploy target; see [AWS](/deploy/aws/).
:::

A browser tab gets a short-lived token from `POST /api/web/session` instead of holding the API key; the flow is on [API › Web sessions](/api/web-sessions). This page covers where the secrets and limits come from in the deployment.

The API reads the secrets and limits as ordinary environment variables. Cloud Run resolves the secrets through the API service account's `roles/secretmanager.secretAccessor` grant, so the container needs no cloud SDK.

| Environment variable                      | Default                    | Source                                                                                                                                                          |
| ----------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEB_SESSION_SIGNING_KEY`                 | generated 64-character key | Secret `<app_name>-web-session-signing-key`, written from `random_password.web_session_signing_key`                                                             |
| `TURNSTILE_SECRET_KEY`                    | not mounted                | Secret `<app_name>-turnstile-secret-key`, value added by hand; mounted when `turnstile_enabled = true`                                                          |
| `WEB_SESSION_REQUIRE_TURNSTILE`           | `true`                     | `web_session_require_turnstile`. When true and no Turnstile secret is mounted, `POST /api/web/session` returns `503`                                            |
| `ECHOFORGE_API_KEYS`                      | one generated `sk_…` key   | Secret `<app_name>-api-keys`, comma-separated. First version from `random_password.service_api_key`, later ones by hand                                         |
| `TRUST_PROXY_HOPS`                        | `1`                        | `api_trust_proxy_hops`. 1 for Cloud Run alone, 2 behind a Firebase Hosting rewrite or CloudFront -> Function URL                                                |
| `CLOUDFRONT_ORIGIN_VERIFY`                | random 64-char value       | Injected by CloudFront on `/api/*` and checked by the API; direct Function URL HTTP requests without it get 403. Use the CloudFront/web URL for API-key clients |
| `WEB_SESSION_TTL_SECONDS`                 | `43200` (12 h)             | `web_session_ttl_seconds`                                                                                                                                       |
| `WEB_SESSION_MAX_AGE_SECONDS`             | `604800` (7 days)          | `web_session_max_age_seconds`                                                                                                                                   |
| `WEB_SESSION_REFRESH_GRACE_SECONDS`       | `3600` (1 h)               | `web_session_refresh_grace_seconds`                                                                                                                             |
| `WEB_SESSION_MAX_ACTIVE_JOBS`             | `2`                        | `web_session_max_active_jobs`                                                                                                                                   |
| `WEB_SESSION_MAX_CLONES_PER_HOUR`         | `10`                       | `web_session_max_clones_per_hour`                                                                                                                               |
| `WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR` | `20`                       | `web_session_max_creates_per_ip_per_hour`                                                                                                                       |

::: warning Secrets in Terraform state
The generated signing key and service API key are in Terraform state as well as Secret Manager. The state bucket is private and versioned; keep access to it restricted. Read the service key with `terraform output -raw service_api_key`.
:::

## API keys

Only keys listed in `ECHOFORGE_API_KEYS` are accepted. To add or rotate keys, add a new secret version holding the whole list:

```bash
printf 'sk_one,ek_two' | gcloud secrets versions add <app_name>-api-keys --data-file=-
```

Cloud Run reads `latest` when a new revision starts, so redeploy (or release) to pick it up.

## Turnstile

Terraform owns the secret but never its value, so a release can't drop it. To turn Turnstile on:

1. In Cloudflare, create a Turnstile widget in Managed mode. Its hostnames are the web app's domains (the CloudFront domain on AWS, the Firebase domain on GCP, any custom domain) plus `localhost` for testing.
2. Add the secret key once.
   - AWS:

     ```bash
     aws secretsmanager put-secret-value --region us-west-2 \
       --secret-id <app_name>/turnstile-secret-key --secret-string file://turnstile.txt
     ```

     A running API picks the value up within five minutes.

   - GCP:

     ```bash
     printf '<secret>' | gcloud secrets versions add <app_name>-turnstile-secret-key --data-file=-
     ```

     Then set `turnstile_enabled = true` and remove any `web_session_require_turnstile = false` line.

3. Set the public site key as a repository variable, so release builds of the web app render the widget: `gh variable set TURNSTILE_SITE_KEY --body <site-key>`. The next release picks it up. Without it the web app sends no token, and the deployed API refuses every new web session.

For local development, put `VITE_TURNSTILE_SITE_KEY=<site-key>` in `apps/web/.env.local`, or leave it unset when the local API doesn't require Turnstile.

Until the secret is added, with `web_session_require_turnstile = true` (the default), the deployed API refuses to create web sessions (`503`) rather than skip the bot check.

The alpha ran (until #62) with `web_session_require_turnstile = false` and tighter limits in `terraform.tfvars`: 1 active job per tab and 5 new sessions per IP per hour. Sessions were then issued without a bot check, and the per-IP and per-session limits plus `voice_job_max_concurrent` bounded the queue and the spend.

Without a signing key, `/api/web/*` returns `503`; the API-key routes keep working either way.
