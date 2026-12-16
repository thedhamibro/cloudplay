#!/bin/bash
# Start JCloudPlay.
#   start.sh            open the game launcher (GTK)
#   start.sh <game_id>  boot straight into that game (no launcher)
# Start it detached so it does not swallow your terminal on Hyprland, e.g.:
#   hyprctl dispatch 'hl.dsp.exec_cmd("/path/to/cloudplay/scripts/start.sh")'
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
if [ -n "$1" ]; then
  case "$1" in
    *[!0-9]*) echo "game id must be a number" >&2; exit 2 ;;
  esac
  cd "$ROOT" || exit 1
  mkdir -p "$HOME/.cache/jcloudplay/logs"
  exec node_modules/electron/dist/electron . --ozone-platform=wayland --game "$1" \
    > "$HOME/.cache/jcloudplay/logs/$(date +%Y%m%d-%H%M%S)-game-$1.log" 2>&1
fi
exec python3 "$ROOT/launcher/jcloudplay-launcher.py"
