#!/bin/bash
# Build JioCloudPlay and add it to the app menu. Safe to run again, e.g. after git pull.
# The menu entry points at this folder, so run it again if you move the folder.
set -e
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
cd "$ROOT"

npm install
npx install-electron
npm run build

APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$APPS"
# Exec is quoted so a folder with spaces in its path still works.
cat > "$APPS/jcloudplay.desktop" <<ENTRY
[Desktop Entry]
Type=Application
Name=JioCloudPlay
Comment=Launch JioGames Cloud games
Exec="$ROOT/launcher/jcloudplay-launcher"
Icon=applications-games
Categories=Game;
Terminal=false
StartupWMClass=dev.sehajj.jcloudplay.launcher
ENTRY

echo "Done. Open JioCloudPlay from your app menu."
