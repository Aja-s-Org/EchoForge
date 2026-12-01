# EchoForge web app design

Wireframes and brand assets for the browser frontend. The app itself is in [apps/web](../../apps/web/README.md).

Open any page in `wireframes/` straight in a browser; they are static HTML with no build step. The editable original is a claude.ai design canvas, [EchoForge wireframes](https://claude.ai/artifact/X5ugjug7v321DNTXoyYAfY), which only people it is shared with can open. When the canvas changes, export it again and replace these files.

## Screens

| File | What it shows |
|---|---|
| [wireframes/home.html](wireframes/home.html) | Upload panel (reference voice + script) and "Your files in this tab", one row per job state: generating with per-part bars, starting a worker, ready (player + WAV download), failed (reason + Try again) |
| [wireframes/job-detail.html](wireframes/job-detail.html) | One split clone: stage stepper, a card per part with its chunk progress, the reference voice and the script marked where each part begins |
| [wireframes/first-visit.html](wireframes/first-visit.html) | Drop zone while a file is dragged over it, the time estimate once both steps are filled, and the empty list |
| [wireframes/phone.html](wireframes/phone.html) | The home screen at 390 px wide |
| [wireframes/logo.html](wireframes/logo.html) | Logo sheet: mark, dark and light lockups, small sizes, colours |
| [wireframes/session-flow.html](wireframes/session-flow.html) | How a tab keeps its own job list in sessionStorage |

Example scripts, file names and times in the wireframes are made up. `[RETENTION]` marks a value still to be decided (how long results are kept).

## Logo

A double helix whose rungs are audio level bars, so it reads as DNA processing sound.

- [logo/echoforge-mark.svg](logo/echoforge-mark.svg): the mark on its tile, for 48 px and up.
- [logo/echoforge-favicon.svg](logo/echoforge-favicon.svg): rungs dropped and strands thickened, for 32 px and below.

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

## Behaviour the wireframes assume

- **Each tab lists only its own jobs.** The tab keeps the job IDs it started in sessionStorage and only ever shows those. A reload keeps the list; closing the tab clears it, though the jobs still finish on the server; a new tab starts empty. The home screen says this under the list.
- **Progress comes from `GET /voice/jobs/:id`**, polled every few seconds while a job runs. Split clones (#52) report each part's chunk count, which the per-part bars show.
- **Download links expire**, so the download button fetches a fresh one from `GET /voice/results/:id` on each click.
- **The browser never holds the API key.** It gets a short-lived per-tab token from the API instead (#58). Building the app itself is #59.
