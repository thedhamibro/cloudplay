#!/bin/bash
# Stop JioCloudPlay: the game window and the launcher. Only processes belonging to this folder are
# touched, so other Electron apps keep running.
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd -P)"
ELECTRON="$ROOT/node_modules/electron/dist/electron"
LAUNCHER="$ROOT/launcher/jcloudplay-launcher.py"

for d in /proc/[0-9]*; do
  pid=${d#/proc/}
  exe=$(readlink "$d/exe" 2>/dev/null) || continue
  # " (deleted)" is added when the file was replaced while running, e.g. by npm install.
  if [ "${exe% (deleted)}" = "$ELECTRON" ]; then
    # Only the main process: its helpers (--type=...) exit with it.
    tr '\0' '\n' < "$d/cmdline" 2>/dev/null | grep -q '^--type=' || kill "$pid" 2>/dev/null
    continue
  fi
  case "${exe##*/}" in python*) ;; *) continue ;; esac
  script=$(tr '\0' '\n' < "$d/cmdline" 2>/dev/null | grep -m1 'jcloudplay-launcher\.py$')
  [ -n "$script" ] || continue
  case "$script" in /*) ;; *) script="$(readlink "$d/cwd")/$script" ;; esac
  [ "$(readlink -f "$script")" = "$LAUNCHER" ] && kill "$pid" 2>/dev/null
done
