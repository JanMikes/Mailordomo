#!/usr/bin/env bash
# Renders every icon file from assets/icons/*.svg (the outputs are committed):
#   public/favicon.svg, public/favicon-32.png, public/apple-touch-icon.png (UI, also its header logo)
#   notifier/AppIcon.icns (the notifier app, so notifications carry the Mailordomo icon)
# icon.svg is the small mark (16 px and up), app-icon.svg the macOS app icon (padded tile with shadow).
# Needs rsvg-convert (brew install librsvg) and iconutil (macOS).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/assets/icons"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cp "$SRC/icon.svg" "$ROOT/public/favicon.svg"
rsvg-convert -w 32 -h 32 "$SRC/icon.svg" -o "$ROOT/public/favicon-32.png"
rsvg-convert -w 180 -h 180 "$SRC/app-icon.svg" -o "$ROOT/public/apple-touch-icon.png"

ICONSET="$TMP/AppIcon.iconset"
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  # The smallest sizes use the unpadded mark: the app icon's margins and shadow turn to mush there.
  src="$SRC/app-icon.svg"
  [[ $size -le 32 ]] && src="$SRC/icon.svg"
  rsvg-convert -w "$size" -h "$size" "$src" -o "$ICONSET/icon_${size}x${size}.png"
  rsvg-convert -w $((size * 2)) -h $((size * 2)) "$SRC/app-icon.svg" -o "$ICONSET/icon_${size}x${size}@2x.png"
done
iconutil -c icns "$ICONSET" -o "$ROOT/notifier/AppIcon.icns"
echo "Icons written to public/ and notifier/AppIcon.icns"
