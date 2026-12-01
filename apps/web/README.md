# EchoForge web app

The browser frontend (#59): upload a reference voice, type a script, and follow the clones started from this tab. Vite + React + TypeScript, built as static files.

Designs: [docs/design](../../docs/design/README.md).

## Run it

```bash
npx nx serve web          # http://localhost:4200, /api proxied to http://localhost:3000
ECHOFORGE_API_ORIGIN=https://<api-host> npx nx serve web   # against a deployed API
npx nx test web
npx nx build web          # → dist/apps/web
```

Port 4200 is the origin the sample bucket's CORS rule allows by default (`cors_origins` in `infrastructure/gcp/variables.tf`), because the browser uploads samples straight to storage.

## How it works

- **Only relative `/api` paths.** The dev server proxies them; in production the static host forwards them to the API (a Firebase Hosting rewrite on GCP, see `firebase.json`; a CloudFront behaviour on AWS, not set up yet). The browser never holds an API key.
- **Per-tab session (#58).** The first API call creates a web session (`POST /api/web/session`); the token is kept in sessionStorage under `echoforge.session`, refreshed a minute before it expires, and refreshed once more if a call returns 401. If the refresh is refused, a new session starts, and jobs from the old one show as "No longer available".
- **Per-tab job list.** Jobs this tab started are kept in sessionStorage under `echoforge.jobs` (ID, title, voice file name, script, language, estimate). A reload keeps them; closing the tab clears them; a new tab starts empty.
- **Upload.** `POST /voice/request-upload`, then a direct `PUT` (GCS) or multipart `POST` (S3) to storage with exactly the signed headers or fields, then `POST /voice/clone`. Files are checked first against the API's rules: WAV, MP3, FLAC or OGG, at most 50 MB.
- **Polling.** `GET /voice/jobs/:id` every 5 s while the tab is visible and every 30 s while hidden, until a job completes or fails. Split clones show a bar per part.
- **Play and download** each ask `GET /voice/results/:id` for a fresh signed link, since links expire after 15 minutes.
- **Routing** is hash-based (`#/jobs/<id>`), so the host needs no rewrite rules for pages.

## Not done yet

- Hosting on AWS (CloudFront). GCP serves it from Firebase Hosting; see [infrastructure/gcp/README.md](../../infrastructure/gcp/README.md#web-app-on-firebase-hosting-59).
- Cloudflare Turnstile (#62): the client already sends a `turnstileToken` when given one.
- Recording from the microphone, which the wireframes show: browsers record WebM/Opus, which the API doesn't accept yet.
