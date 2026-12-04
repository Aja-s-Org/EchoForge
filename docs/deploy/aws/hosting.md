# AWS web hosting

The web app is a static Vite build in `dist/apps/web`. On AWS it is served from a private S3 bucket through CloudFront, and `/api/*` is forwarded to the API Lambda Function URL on the same origin.

## CloudFront behaviour

`infrastructure/aws/web.tf` creates:

- a private S3 bucket with Origin Access Control (OAC);
- a CloudFront distribution with `web_url` output;
- a CloudFront Function that rewrites extensionless client routes to `/index.html`;
- response header policies for security headers.

### Routes

| Path | Origin / behaviour | Caching / headers |
| --- | --- | --- |
| `/api/*` | Lambda Function URL origin | Caching disabled. Forwards methods/headers except `Host`, injects `x-cloudfront-origin-verify`, adds HSTS, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`. |
| `/assets/*` | S3 web bucket | `Cache-Control: public, max-age=31536000, immutable` because Vite hashes filenames. |
| Everything else | S3 web bucket | `index.html` / unhashed files served with `no-cache`; SPA fallback rewrites extensionless paths to `/index.html`. |

The SPA fallback is a CloudFront Function on the default behaviour, not a global error rewrite. This avoids turning API 403/404 responses into HTML.

## Security headers

Web responses include:

- `Strict-Transport-Security`
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: strict-origin-when-cross-origin`

`/api/*` responses also get `nosniff` and `no-store` from the API response headers policy.

## Release deployment

The AWS release workflow builds the web app, uploads hashed assets, uploads `index.html` and other unhashed files, prunes old assets only when they are absent from both the previous and current release manifests, then invalidates CloudFront `/*`. It does not delete live assets before the new HTML is in place.

## Redeploy only the site

From a release checkout:

```bash
npx nx build web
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

## Custom domain

Leave `web_custom_domain` empty to use the CloudFront domain. To use a custom domain:

1. Set `web_custom_domain`.
2. Provide either an issued ACM certificate ARN in `us-east-1` (`web_certificate_arn`), or a Route 53 hosted zone ID (`web_hosted_zone_id`) so Terraform can create/validate the certificate and alias records.
3. Apply Terraform and use `terraform output web_url`.

`web_price_class` defaults to `PriceClass_100` (North America and Europe). Change it only if you need broader edge coverage.
