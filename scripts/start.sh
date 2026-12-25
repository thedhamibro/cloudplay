#!/bin/bash
# Start JioCloudPlay.
#   start.sh                  open the game launcher (GTK)
#   start.sh <game_id>        boot straight into that game (no launcher)
#   start.sh --force <id>     same, even if a game is already running (it replaces that game)
# Start it detached so it does not swallow your terminal on Hyprland, e.g.:
#   hyprctl dispatch 'hl.dsp.exec_cmd("/path/to/cloudplay/scripts/start.sh")'
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"

# Match the session: Wayland when there is a Wayland socket, X11 otherwise. Same rule as the launcher.
PLATFORM=x11
[ -n "$WAYLAND_DISPLAY" ] && PLATFORM=wayland

FORCE=0
if [ "$1" = "--force" ]; then FORCE=1; shift; fi

# The game window is single instance: starting another game would silently replace the running one
# and end that stream. Print the id of a running game window of ours, if there is one.
running_game() {
  local d args
  for d in /proc/[0-9]*; do
    [ "$(cat "$d/comm" 2>/dev/null)" = electron ] || continue
    [ "$(readlink "$d/cwd" 2>/dev/null)" = "$ROOT" ] || continue
    args=$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null)
    case "$args" in *--type=*) continue ;; esac   # helper processes, not the main one
    # Electron moves the "." app path behind the switches, so the line can read "--game . 4129".
    case "$args" in *"--game "*) args=${args##*--game }; args=${args#. }; echo "${args%% *}"; return ;; esac
  done
}

if [ -n "$1" ]; then
  case "$1" in
    *[!0-9]*) echo "game id must be a number" >&2; exit 2 ;;
  esac
  if [ "$FORCE" != 1 ]; then
    cur=$(running_game)
    if [ -n "$cur" ]; then
      name=$(python3 - "$cur" <<'PY' 2>/dev/null
import json, os, sys
try:
    c = json.load(open(os.path.expanduser('~/.cache/jcloudplay/catalog.json')))['games']
    print(next(g['name'] for g in c if str(g['id']) == sys.argv[1]))
except Exception:
    print('game ' + sys.argv[1])
PY
)
      msg="Already playing ${name:-game $cur}. Close it first, or run: start.sh --force $1"
      echo "$msg" >&2
      notify-send -a JioCloudPlay "JioCloudPlay" "$msg" 2>/dev/null
      exit 3
    fi
  fi
  cd "$ROOT" || exit 1
  mkdir -p "$HOME/.cache/jcloudplay/logs"
  exec node_modules/electron/dist/electron . --ozone-platform="$PLATFORM" --game "$1" \
    > "$HOME/.cache/jcloudplay/logs/$(date +%Y%m%d-%H%M%S)-game-$1.log" 2>&1
fi
exec python3 "$ROOT/launcher/jcloudplay-launcher.py"
