#!/bin/bash
# Stop JioCloudPlay: the game window and the launcher.
# Matches on the exact program name and script path so it never matches this shell itself.
pkill -x electron
for pid in $(ps -eo pid,args | awk '/python3 .*jcloudplay-launcher\.py/ && !/awk/ {print $1}'); do
  kill "$pid" 2>/dev/null
done
