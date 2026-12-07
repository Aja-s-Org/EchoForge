# Web app

`apps/web` is the browser frontend: upload a reference voice, type a script, and follow the clones started from this tab. It's Vite, React and TypeScript, built as static files. The screens it follows are on the [Design](/design/) page.

## Run it

```bash
npx nx serve web          # http://localhost:4200, /api proxied to http://localhost:3000
ECHOFORGE_API_ORIGIN=https://<api-host> npx nx serve web   # against a deployed API
npx nx test web
npx nx build web          # → dist/apps/web
```

Port 4200 is the origin the samples bucket's CORS rule allows by default (`cors_origins`, `http://localhost:4200`), because the browser uploads samples straight to storage.

## How it works

- **Only relative `/api` paths.** The dev server proxies them. In production a CloudFront [`/api/*` behaviour](/deploy/aws/hosting) forwards them to the API. The browser never holds an API key.
- **A session per tab.** The first API call creates a [web session](/api/web-sessions). The token is kept in sessionStorage under `echoforge.session`, refreshed a minute before it expires, and refreshed once more if a call returns `401`. If the refresh is refused, a new session starts, and jobs from the old one show as "No longer available".
- **A job list per tab.** Jobs this tab started are kept in sessionStorage under `echoforge.jobs`: ID, title, voice file name, script, language and estimate. A reload keeps them, closing the tab clears them, and a new tab starts empty.
- **Upload.** `POST /voice/request-upload`, then a multipart `POST` straight to S3 with exactly the signed fields, then `POST /voice/clone`. Files are checked first against the API's rules: WAV, MP3, FLAC or OGG, at most 50 MB.
- **Voice consent.** Above the start button is a required checkbox, unticked by default: "I am the person in this recording, or I have their permission to clone their voice." **Start cloning** stays disabled until it is ticked, the clone sends `voiceConsent: { accepted: true, version }`, and the box unticks again for the next clone. The wording and version come from `src/lib/voiceConsent.ts`, a copy of the API's constant that `voiceConsent.test.ts` keeps identical. The box also unticks whenever the chosen recording changes or is removed, since the wording says "this recording". If the API answers `VoiceConsentOutdated` (its wording is newer than the page's), the form asks the user to reload; on `VoiceConsentRequired` (for example a login that lost admin mid-session, so the form sent no consent) it says "Tick the consent box and try again." Admins don't see the box and send no `voiceConsent`. See [Voice consent](/api/clone-a-voice#voice-consent).
- **Polling.** `GET /voice/jobs/:id` every 5 seconds while the tab is visible and every 30 seconds while hidden, until a job completes or fails.
- **Progress (#132).** Every clone, split or not, shows one bar from the API's `progress` (0 to 100), plain stages (Queued → Starting → Generating n% → Saving → Ready, or Failed) and "about N min left", worked out from the estimate and the progress so it never counts down to zero and stays there. The app never mentions parts, chunks or joining; the API doesn't send them to a web session. A failed clone shows a short friendly message and **Try again**, with no download; its credits are refunded. See [When a part fails](/performance/#when-a-part-fails) for how quickly a broken clone turns **Failed**.
- **Play and download** each ask for a fresh signed link, since links expire: play uses `GET /voice/results/:id/playback`, download `GET /voice/results/:id`. An anonymous visitor's clones are listen-only: a **Sign up to download** link replaces the WAV button.
- **Credits.** Above the start button, the form shows the minutes of audio left (from `GET /voice/credits`, once the tab has a session), when they reset, and roughly how much the typed script will use. After logging in, the app claims the tab's clones for the account and re-reads statuses and the balance. See [Credits](/api/credits).
- **Account menu (#141).** Logged out, the header shows **Settings**, **Log in** and **Sign up**. Logged in, it ends with the account name, first letter upper-cased for display only (`aja` shows as `Aja`; the stored name is unchanged), or the email, or "your account" when there is neither. The button's tooltip has the full name and the email (`Aja · aja@example.com`), or the email alone when there is no name, so a long name truncated in the header can still be read. A blank or whitespace-only name counts as no name. The name is a menu button with a chevron that opens **History**, **Settings**, **Admin** (admins only) and **Log out**. It follows the WAI-ARIA menu button pattern (`aria-haspopup="menu"`, `aria-expanded`, `role="menu"` and `menuitem`): Enter, Space or Down opens it on the first item and Up on the last; Up, Down, Home and End move between items; Escape closes it and puts focus back on the name; Tab, a click outside, choosing an item or any other route change closes it. Log out goes home and puts focus on **Log in**. The menu opens right-aligned under the name and stays on screen at phone widths. It's built in `Header.tsx` with React state and refs, and `Header.test.tsx` covers it.
- **Settings and emails (#120).** A logged-in user's settings page has **Email me when long clones finish**, ticked by default, saved straight away with `PATCH /account/profile` (`notifyLongClones`). The [clone-finished email](/api/accounts#clone-finished-emails) links to `#/history/<id>`, which highlights that clone; a logged-out visitor logs in first and comes back to it (sessionStorage, `echoforge.returnTo`).
- **Enhance (#162).** The header's **Clone** and **Enhance** tabs switch between cloning and `#/enhance`, which cleans up a recording. Pick a file and a mode (only **Remove background noise**, `denoise`, for now); once the browser has read the file's length the page shows the time and credits from `GET /voice/enhance/estimate`, and refuses a recording longer than the deployment enhances. **Enhance** uploads the file like a clone's sample and calls `POST /voice/enhance`. There is no voice-consent box, since nothing is cloned; the page says "Only enhance recordings you have the right to use." The job's page has a before/after player (the uploaded recording, then the result) and the usual download. Enhancements share the tab's job list and the account history with clones, labelled as enhancements, and **Try again** goes back to the Enhance tab.
- **Routing** is hash-based (`#/jobs/<id>`, `#/history/<id>`), so the host needs no rewrite rules for pages.

## Not done yet

- Cloudflare Turnstile (#62). The client already sends a `turnstileToken` when given one.
- Recording from the microphone, which the wireframes show. Browsers record WebM/Opus, which the API doesn't accept yet.
