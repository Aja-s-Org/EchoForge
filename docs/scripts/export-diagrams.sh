#!/usr/bin/env bash
# Re-exports every docs/public/diagrams/*.drawio.svg after it was edited in draw.io.
#
# Each file is both the image the site shows and the editable diagram. draw.io's own
# save makes the colours follow the viewer's light/dark setting and adds a PNG copy of
# every label; this export keeps the colours as drawn and drops the PNG copies.
#
# Usage: bash docs/scripts/export-diagrams.sh
# Set DRAWIO to the draw.io executable if it isn't on PATH or in the default place.
set -euo pipefail

dir="$(cd "$(dirname "$0")/../public/diagrams" && pwd)"

if [[ -z "${DRAWIO:-}" ]]; then
  for candidate in drawio draw.io "/c/Program Files/draw.io/draw.io.exe" \
    "/Applications/draw.io.app/Contents/MacOS/draw.io"; do
    if command -v "$candidate" >/dev/null 2>&1 || [[ -x "$candidate" ]]; then
      DRAWIO="$candidate"
      break
    fi
  done
fi
: "${DRAWIO:?draw.io not found; set DRAWIO to its executable}"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

for file in "$dir"/*.drawio.svg; do
  name="$(basename "$file")"
  "$DRAWIO" --export --format svg --theme light --embed-diagram \
    --output "$tmp/$name" "$file" >/dev/null
  perl -pi -e 's/<image [^>]*?xlink:href="data:image\/png;base64,[^"]*"[^>]*?\/>//g' "$tmp/$name"
  mv "$tmp/$name" "$file"
  echo "exported $name"
done
