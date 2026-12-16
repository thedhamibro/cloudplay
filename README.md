# JCloudPlay

A Linux client for JioGames Cloud (cloudplay.jiogames.com). A GTK launcher picks the game; an
Electron window runs the site and adds a stats HUD, recording, screenshots and auto-skip of the
start screens. Based on the MIT-licensed JCloudPlay by Om Honrao (see LICENSE); the React UI,
Discord presence and Windows packaging of the original were dropped.

## Run
```
npm install && node node_modules/electron/install.js   # once
npm run build                                          # after editing electron/
scripts/start.sh            # launcher
scripts/start.sh 4341       # straight into a game (id from the catalog)
scripts/stop.sh
```
First time: open the launcher, press the login button, log in to Jio in the window, close it, press
Refresh (Ctrl+R). Keep `package.json` `name` as `jcloudplay` and do not add `productName`: Electron
derives its data folder (and your saved login) from it (`~/.config/jcloudplay`).

## Code map
| Path | What |
|---|---|
| `launcher/jcloudplay-launcher.py` | GTK4/libadwaita launcher: covers, search, favourites, recent, collections, settings, logs. Starts Electron with `--game ID`, `--login` or `--export-catalog`. |
| `electron/main.ts` | Startup, argument modes, single instance, portal window, `launchGame`, keep-awake. |
| `electron/catalog.ts` | `--export-catalog`: catalog and home page rows from Jio's API, run inside the page so the token stays there. |
| `electron/session.ts` | IPC: trusted clicks and keys for auto-skip, settings, recording and screenshot files. |
| `electron/settings.ts`, `logger.ts` | Settings file reader, console logger. |
| `electron/preload/` | Runs in the game page: `hook.ts` (WebRTC hook), `stats.ts`, `hud.ts`, `record.ts`, `autoskip.ts`, `keys.ts`, `gaming.ts` (live state: cursor hide, shortcut block, keep awake). |
| `tools/` | Debug helpers (CDP over `--remote-debugging-port`, GPU/CPU sampling). Never leave the debug port open. |

## Files
- Settings `~/.config/jcloudplay/settings.json` (launcher dialog edits it): autoSkip, hudOnStart,
  bitrateMbps, lowLatency, recordDir, screenshotDir.
- Launcher state `~/.config/jcloudplay/launcher.json`; cache `~/.cache/jcloudplay/` (catalog.json,
  featured.json, art/, logs/).
- In game: Ctrl+Shift+O HUD, Ctrl+Shift+R record, Ctrl+Shift+P screenshot, F11 fullscreen.

## Gotchas
- Wayland: Electron `globalShortcut` does not work, so hotkeys are page key handlers.
- A second `electron` run with the same profile forwards to the running one (single instance), so
  never run `--export-catalog` while playing.
- Vendors: Blacknut (same-origin iframe player), Gamestream (top frame video), Ubitus (cross-origin
  iframe, preload runs in it via `nodeIntegrationInSubFrames`).
- Hardware H264 decoding is on by default (checked); no flags needed. The HUD decoder label can say
  "unknown".
- Idle sessions are closed by the site after about 3 minutes.
