# This site

The site is built with [VitePress](https://vitepress.dev) from the Markdown in `docs/`, and published to GitHub Pages by `.github/workflows/docs.yml`.

## Editing

```bash
npx nx run docs:dev      # live preview at http://localhost:5173/EchoForge/
npx nx run docs:build    # what the workflow runs; fails on dead links
```

- Pages are plain Markdown. The sidebar and top navigation are in `docs/.vitepress/config.mts`; add a new page there too.
- Link pages by their site path, such as `/api/reference`, not by file path.
- Link to code and files outside `docs/` with a full GitHub URL, so the link works on the site.
- Files in `docs/public/` are served as they are, from the site root.

## Diagrams

Diagrams are draw.io files saved as `docs/public/diagrams/*.drawio.svg`. Each one is both the image the site shows and the editable diagram.

1. Open the `.drawio.svg` in draw.io (desktop or [app.diagrams.net](https://app.diagrams.net)), edit it, and save.
2. Run the export script, which keeps the colours as drawn and drops the PNG copies draw.io adds:

   ```bash
   bash docs/scripts/export-diagrams.sh
   ```

   Set `DRAWIO` to the draw.io executable if the script can't find it.

The diagrams use the brand colours from [Design](/design/#tokens): teal for compute, blue for messaging and scheduling, amber for storage, grey for clients and optional parts.

## Publishing

A push to `main` that changes `docs/**` builds and deploys the site; it can also be run by hand from the Actions tab. Setting the repository variable `DOCS_ENABLED` to `false` stops it. The workflow doesn't depend on `CI_ENABLED`, so the docs keep publishing while CI is off.

GitHub Pages must be set to deploy from GitHub Actions (Settings › Pages › Source).

## Not on the site

`TEST_COVERAGE.md`, `TESTING_QUICK_START.md` and `IMPLEMENTATION_SUMMARY.md` stay in the repository root for now.
