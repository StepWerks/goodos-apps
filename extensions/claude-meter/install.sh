#!/usr/bin/env bash
# Installs the Claude Meter GNOME Shell extension.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
UUID="claude-meter@cbruno"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

mkdir -p "$DEST"
cp "$DIR"/extension/{metadata.json,extension.js,stylesheet.css,stylesheet-light.css} "$DEST/"

# Remove the older tray-app version if present.
rm -f "$HOME/.config/autostart/claude-meter.desktop" "$HOME/.local/bin/claude-meter"

# Add to GNOME's enabled list directly (works even before the shell has seen it).
cur=$(gsettings get org.gnome.shell enabled-extensions)
case "$cur" in
  *"$UUID"*) ;;
  "@as []") gsettings set org.gnome.shell enabled-extensions "['$UUID']" ;;
  *) gsettings set org.gnome.shell enabled-extensions "${cur%]}, '$UUID']" ;;
esac
echo "Installed Claude Meter. Log out and back in to load it."
