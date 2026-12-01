# Web hosting

The [web app](/components/web-app) is served by Firebase Hosting at `https://<project>.web.app` (`terraform output web_url`).

- `hosting.tf` enables the Firebase APIs, adds Firebase to the project and creates the default Hosting site.
- The release build's `deploy-web` step uploads `dist/apps/web` with `firebase deploy`, after `terraform apply`.
- `firebase.json` at the repository root rewrites `/api/**` to the `echoforge-api` Cloud Run service. The page and the API share one origin, so API calls need no CORS.

## Settings that follow from the rewrite

- **`api_trust_proxy_hops = 2`.** The rewrite adds a proxy in front of Cloud Run. Without this, every visitor would share the Firebase proxy's address for the per-IP session limit. A caller going straight to the `run.app` URL can then put one made-up address in `X-Forwarded-For`; Turnstile (#62) is the real defence against that.
- **`cors_origins` lists both Hosting domains**, because the browser uploads samples straight to the bucket.

## Redeploy only the site

From a checkout of a release tag:

```bash
npx nx build web
npx firebase-tools deploy --only hosting --project <project>
```
