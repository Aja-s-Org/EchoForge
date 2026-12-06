# Web hosting

::: warning Shelved
The Google Cloud deployment is shelved as of 2026-12-06, so this page's Google Cloud sections aren't maintained or tested, and may fall behind AWS: accounts, credits and the Chatterbox model will be AWS-only. AWS is the supported deploy target; see [AWS](/deploy/aws/).
:::

The [web app](/components/web-app) is static files. The AWS deployment (and the
shelved Google Cloud one) serves the same `dist/apps/web` build and forwards
`/api/**` to the API on the same origin, so the page and the API share one
origin and browser API calls need no CORS. See also
[AWS › Web hosting](./aws/hosting).

## AWS (S3 and CloudFront)

`web.tf` creates a private S3 bucket for `dist/apps/web` and serves it through
CloudFront with Origin Access Control. `terraform output web_url` is the
CloudFront domain, or the custom domain when `web_custom_domain` is set.

- **`/api/*`** is an ordered CloudFront behaviour to the API Function URL. It
  forwards every method and header except `Host`, disables caching, adds HSTS,
  `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`, and injects a
  secret `x-cloudfront-origin-verify` header. The API rejects HTTP requests that
  are missing that header, so direct Function URL calls cannot spoof
  `X-Forwarded-For` to bypass per-IP session limits. Use the CloudFront/web URL
  for API-key clients.
- **`/assets/*`** is cached for a year and marked immutable, because Vite
  hashes those file names.
- **Everything else** (`index.html`) is fetched from S3 on each request. A
  CloudFront Function rewrites paths without a file extension to `index.html`,
  so client routes fall back to the app without turning API 403/404 responses
  into HTML.
- **Security headers** come from CloudFront response headers policies: HSTS,
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and
  `Referrer-Policy: strict-origin-when-cross-origin`.
- The release workflow builds the app, uploads new assets, uploads `index.html`
  and other unhashed files, prunes assets older than the current or previous
  release, and then invalidates `/*`. It does not delete live assets before the
  new HTML is in place.

### Settings that follow from the CloudFront hop

- **`api_trust_proxy_hops = 2`.** CloudFront and the Function URL add two
  proxies in front of the Lambda. This is set in `terraform.tfvars`. Direct
  Function URL calls are rejected by the API unless they carry CloudFront's
  secret origin header, so clients should use the CloudFront/web URL.
- **`cors_origins`** only needs extra origins such as the dev server. Terraform
  adds the CloudFront domain and any custom web domain to the samples bucket's
  CORS rule automatically, because uploads go straight to S3.

### Custom domain

Set `web_custom_domain` and either an issued `web_certificate_arn` in
`us-east-1` or a `web_hosted_zone_id` so Terraform can create and validate the
certificate and the alias records. See
[AWS › Web app](https://github.com/Aja-s-Org/EchoForge/blob/main/infrastructure/aws/README.md#web-app).

## Google Cloud (shelved): Firebase Hosting

The web app is served by Firebase Hosting at `https://<project>.web.app`
(`terraform output web_url`).

- `hosting.tf` enables the Firebase APIs, adds Firebase to the project and creates the default Hosting site.
- The release build's `deploy-web` step uploads `dist/apps/web` with `firebase deploy`, after `terraform apply`.
- `firebase.json` at the repository root rewrites `/api/**` to the `echoforge-api` Cloud Run service.

### Settings that follow from the rewrite

- **`api_trust_proxy_hops = 2`.** The rewrite adds a proxy in front of Cloud Run. Without this, every visitor would share the Firebase proxy's address for the per-IP session limit. A caller going straight to the `run.app` URL can then put one made-up address in `X-Forwarded-For`; Turnstile (#62) is the real defence against that.
- **`cors_origins` lists both Hosting domains**, because the browser uploads samples straight to the bucket.

## Redeploy only the site

From a checkout of a release tag:

```bash
npx nx build web
```

On AWS:

```bash
BUCKET="$(terraform -chdir=infrastructure/aws output -raw web_bucket_name)"
DIST="$(terraform -chdir=infrastructure/aws output -raw web_distribution_id)"
OLD="$(mktemp)"
MANIFEST="assets-manifest.txt"
EXISTING="$(aws s3api list-objects-v2 --bucket "$BUCKET" --prefix "$MANIFEST" \
  --query "Contents[?Key=='$MANIFEST'].Key | [0]" --output text)"
if [ "$EXISTING" != "None" ]; then
  aws s3 cp "s3://$BUCKET/$MANIFEST" "$OLD"
else
  : > "$OLD"
fi
CUR="$(mktemp)"
find dist/apps/web/assets -type f | sed 's#^dist/apps/web/##' | sort -u > "$CUR"
aws s3 sync dist/apps/web/assets "s3://$BUCKET/assets" \
  --cache-control "public, max-age=31536000, immutable"
aws s3 sync dist/apps/web "s3://$BUCKET" --delete \
  --exclude "assets/*" --exclude "$MANIFEST" --cache-control "no-cache"
KEEP="$(mktemp)"
cat "$OLD" "$CUR" | sort -u > "$KEEP"
aws s3api list-objects-v2 --bucket "$BUCKET" --prefix "assets/" \
  --query 'Contents[].Key' --output text | tr '\t' '\n' | sed '/^$/d; /^None$/d' | sort -u |
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    if ! grep -Fqx "$key" "$KEEP"; then
      aws s3 rm "s3://$BUCKET/$key"
    fi
  done
aws s3 cp "$CUR" "s3://$BUCKET/$MANIFEST" --cache-control "no-cache"
aws cloudfront create-invalidation --distribution-id "$DIST" --paths '/*'
```

On the shelved Google Cloud deployment:

```bash
npx firebase-tools deploy --only hosting --project <project>
```
