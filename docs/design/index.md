# Design

Wireframes and brand assets for the [web app](/components/web-app).

The wireframes are static HTML pages; each opens in a new tab. The editable original is a claude.ai design canvas, [EchoForge wireframes](https://claude.ai/artifact/X5ugjug7v321DNTXoyYAfY), which only people it's shared with can open. When the canvas changes, export it again and replace the files in `docs/public/design/wireframes/`.

## Screens

| Screen | What it shows |
|---|---|
| <a href="/EchoForge/design/wireframes/home.html" target="_blank">Home</a> | Upload panel (reference voice and script) and "Your files in this tab", one row per job state: generating with a single progress bar and time left, starting, ready (player and WAV download), failed (reason and Try again) |
| <a href="/EchoForge/design/wireframes/job-detail.html" target="_blank">Job detail</a> | One clone: stage stepper, the reference voice and the script. This wireframe predates #132 and still shows a card per part; the app shows one progress bar instead |
| <a href="/EchoForge/design/wireframes/first-visit.html" target="_blank">First visit</a> | Drop zone while a file is dragged over it, the time estimate once both steps are filled, and the empty list |
| <a href="/EchoForge/design/wireframes/phone.html" target="_blank">Phone</a> | The home screen at 390 px wide |
| <a href="/EchoForge/design/wireframes/logo.html" target="_blank">Logo sheet</a> | Mark, dark and light lockups, small sizes, colours |
| <a href="/EchoForge/design/wireframes/session-flow.html" target="_blank">Session flow</a> | How a tab keeps its own job list in sessionStorage |

Example scripts, file names and times in the wireframes are made up. `[RETENTION]` marks a value still to be decided (how long results are kept).

## Logo

A double helix whose rungs are audio level bars, so it reads as DNA processing sound.

| | File | Use |
|---|---|---|
| <img src="/design/logo/echoforge-mark.svg" alt="EchoForge mark" width="64"> | [`echoforge-mark.svg`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/public/design/logo/echoforge-mark.svg) | The mark on its tile, for 48 px and up |
| <img src="/design/logo/echoforge-favicon.svg" alt="EchoForge favicon" width="32"> | [`echoforge-favicon.svg`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/public/design/logo/echoforge-favicon.svg) | Rungs dropped and strands thickened, for 32 px and below |

## Tokens

| Token | Value | Use |
|---|---|---|
| Ink | `#0B1114` | Page background |
| Surface | `#0F171B` | Cards and panels |
| Border | `#1C272D` | Card borders, dividers |
| Signal teal | `#2BD4B4` | Primary buttons, progress, the main helix strand; text on it is `#04211C` |
| Teal text | `#5FE3C8` | Links and teal labels on dark backgrounds |
| Helix blue | `#4FA8E8` | The second strand, waveforms |
| Text | `#E6EEF0` | Body text |
| Muted text | `#93A7AF` / `#7D939B` | Secondary and tertiary text (both pass 4.5:1 on Ink) |
| Amber | `#E9B44C` | Queued / starting |
| Red | `#F2898A` | Failed |

Type: Space Grotesk for headings, Inter for text, JetBrains Mono for job IDs and counts. Buttons and inputs are at least 44 px tall.

This site and its [diagrams](/contributing/docs-site#diagrams) use the same tokens.

## Behaviour the wireframes assume

- **Each tab lists only its own jobs.** The tab keeps the job IDs it started in sessionStorage and only ever shows those. A reload keeps the list; closing the tab clears it, though the jobs still finish on the server; a new tab starts empty. The home screen says this under the list.
- **Progress comes from `GET /voice/jobs/:id`**, polled every few seconds while a job runs. Since #132 it is one value from 0 to 100 per clone, which one bar shows; the per-part bars and part cards in the wireframes are no longer built.
- **Download links expire**, so the download button fetches a fresh one from `GET /voice/results/:id` on each click.
- **The browser never holds the API key.** It gets a short-lived per-tab token from the API instead ([Web sessions](/api/web-sessions)).
