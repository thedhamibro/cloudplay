import { app, BrowserWindow, ipcMain, powerSaveBlocker } from 'electron';
import * as path from 'path';
import { logger } from './logger';
import { runCatalogExport } from './catalog';
import { stopGpuRecording } from './gpurec';
import { loadSettings } from './settings';
import { registerSessionIpc } from './session';
import { endSession, recoverPlaytime, startSession } from './playtime';

let portalWindow: BrowserWindow | null = null;
let displayBlockerId: number | null = null;

// Direct launch: `--game <id>` (or `--game=<id>`) skips the launcher window and boots straight
// into that game. The id is the game_id used by cloudplay.jiogames.com/game-details.
function parseGameId(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const m = /^--game=(.*)$/.exec(argv[i]);
    const v = m ? m[1] : argv[i] === '--game' ? argv[i + 1] : undefined;
    if (v !== undefined) return /^\d{1,9}$/.test(v) ? v : null;
  }
  return null;
}

const directGameId = parseGameId(process.argv);
const exportCatalog = process.argv.includes('--export-catalog');
const directLaunch = process.argv.some((a) => a === '--game' || a.startsWith('--game='));


// What the Play button on the site does is purely client side: it stores the game in localStorage and
// opens /gameplay, which builds the vendor stream from those keys. So we do the same without ever
// rendering the game page. checks.json is a tiny same-origin file, just somewhere to reach the
// site's localStorage and token. Turn off "Fast launch" in the launcher settings (or set JCP_SLOW_LAUNCH=1) to use the old route through the game page.
const FAST_LAUNCH_SCRIPT = (id: string) => `(async () => {
  let tok = localStorage.getItem('jioGamesToken');
  try { const p = JSON.parse(tok); if (typeof p === 'string') tok = p; } catch (e) {}
  if (!tok) return { ok: false, why: 'not logged in' };
  const r = await fetch('https://gajmeisoloab24.jio.com/api/v2/games/gameMaster/${id}/details/', { headers: { 'Access-Token': tok } });
  if (!r.ok) return { ok: false, why: 'details request ' + r.status };
  const g = (await r.json()).game;
  if (!g || !g.lpurl) return { ok: false, why: 'game has no play url' };
  localStorage.setItem('latestGameName', g.lpurl);
  localStorage.setItem('latestSession', '');
  localStorage.removeItem('vendor_name');
  localStorage.removeItem('vendor_game_id');
  localStorage.setItem('latestGameId', String(g.id));
  localStorage.setItem('latestGameTitle', g.nm || '');
  return { ok: true, title: g.nm, host: new URL(g.lpurl).host };
})()`;

async function fastLaunch(id: string): Promise<boolean> {
  createPortalWindow('https://cloudplay.jiogames.com/checks.json');
  const wc = portalWindow?.webContents;
  if (!wc) return false;
  try {
    if (wc.isLoading()) await new Promise<void>((resolve) => wc.once('did-finish-load', () => resolve()));
    const res = (await wc.executeJavaScript(FAST_LAUNCH_SCRIPT(id))) as { ok: boolean; why?: string; title?: string; host?: string };
    if (!res.ok) {
      logger.warn(`Fast launch not possible (${res.why}), using the game page instead.`);
      return false;
    }
    logger.info(`Fast launch: ${res.title} (${res.host}), going straight to the stream page.`);
    void wc.loadURL('https://cloudplay.jiogames.com/gameplay');
    enterFullscreenWhenAsked(wc);
    return true;
  } catch (err) {
    logger.warn(`Fast launch failed (${err}), using the game page instead.`);
    return false;
  }
}

// The stream page refuses to start until the page is fullscreen, and shows an "Enter Fullscreen"
// dialog for it. Browsers only allow fullscreen after a click, but executeJavaScript can run code
// as if it came from a user gesture, so request it ourselves as soon as the dialog appears.
function enterFullscreenWhenAsked(wc: Electron.WebContents) {
  const startedAt = Date.now();
  const tick = async () => {
    if (wc.isDestroyed() || Date.now() - startedAt > 30000) return;
    try {
      if (wc.getURL().includes('/gameplay')) {
        const state = (await wc.executeJavaScript(
          `document.fullscreenElement ? 'full' : /enter fullscreen/i.test(document.body ? document.body.innerText : '') ? 'ask' : 'wait'`,
        )) as string;
        if (state === 'full') return;
        if (state === 'ask') {
          await wc.executeJavaScript('document.documentElement.requestFullscreen().then(() => true, () => false)', true);
          logger.info('Fast launch: entered fullscreen for the stream page.');
          return;
        }
      }
    } catch {
      /* page is navigating, retry */
    }
    setTimeout(tick, 300);
  };
  setTimeout(tick, 1000);
}

// The game being played: the one we were asked to launch, or for a plain portal window whatever the
// site last opened (it keeps that in localStorage).
let launchedGameId: string | null = directGameId;
const STREAM_IDLE_MS = 8000; // the page calls a stream over this long after its last stats
async function currentGame(): Promise<number | null> {
  let id: string | null = launchedGameId;
  if (!id && portalWindow && !portalWindow.webContents.isDestroyed()) {
    try {
      id = (await portalWindow.webContents.executeJavaScript(`localStorage.getItem('latestGameId')`)) as string | null;
    } catch {
      id = null;
    }
  }
  const n = Number(id);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function launchGame(id: string) {
  launchedGameId = id;
  logger.info(`Direct launch: game ${id}`);
  if (process.env.JCP_SLOW_LAUNCH !== '1' && loadSettings().fastLaunch) {
    void fastLaunch(id).then((ok) => {
      if (!ok) launchViaGamePage(id);
    });
    return;
  }
  launchViaGamePage(id);
}

function launchViaGamePage(id: string) {
  createPortalWindow(`https://cloudplay.jiogames.com/game-details?game_id=${id}`);
  const wc = portalWindow?.webContents;
  if (!wc) return;
  // Press Play Now once the game page has rendered. Runs once per launch; if the user is not
  // logged in the button never appears and this gives up after ~40s (log in manually instead).
  const startedAt = Date.now();
  let pressed = false;
  const tryPress = async () => {
    if (pressed || wc.isDestroyed() || Date.now() - startedAt > 40000) return;
    try {
      const url = wc.getURL();
      if (url.includes(`game_id=${id}`)) {
        const ok = await wc.executeJavaScript(
          `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === 'Play Now'); if (!b) return false; b.click(); return true; })()`,
        );
        if (ok) {
          pressed = true;
          logger.info(`Direct launch: pressed Play Now for game ${id}`);
          return;
        }
      }
    } catch (err) {
      /* page navigating, retry */
    }
    setTimeout(tryPress, 700);
  };
  setTimeout(tryPress, 1500);
}


// Single instance. A second launch with --game retargets the open window instead of starting another.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const id = parseGameId(argv);
    if (id) launchGame(id);
    else portalWindow?.focus();
  });

  // Only gather WebRTC candidates on the default-route interface. Without this Chromium also probes
  // every other interface (Tailscale, Docker, VPNs), which can delay the connection and can pick a
  // slower path. Set JCP_ALL_INTERFACES=1 to turn it off.
  if (!process.env.JCP_ALL_INTERFACES) {
    app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'default_public_interface_only');
  }

  app.on('ready', () => {
    registerSessionIpc(directGameId);
    // The game page reports when a stream is live: keep the screen awake while it is.
    ipcMain.on('window:toggle-fullscreen', () => portalWindow?.setFullScreen(!portalWindow.isFullScreen()));
    recoverPlaytime();
    // Several frames report their own live state (the page and the vendor's player frame). The stream
    // is live while any of them is.
    const liveFrames = new Set<string>();
    ipcMain.on('game:live', (event, live: boolean) => {
      const key = `${event.processId}:${event.frameId}`;
      if (live) liveFrames.add(key);
      else liveFrames.delete(key);
      const any = liveFrames.size > 0;
      setKeepAwake(any);
      if (any) void currentGame().then((id) => id && startSession(id));
      else endSession(Date.now() - STREAM_IDLE_MS);
    });

    logger.info('Electron Main process ready.');
    if (exportCatalog) {
      void runCatalogExport(process.argv).then((code) => app.exit(code));
    } else if (directLaunch) {
      if (directGameId) {
        launchGame(directGameId);
      } else {
        logger.error('Invalid --game value (expected a numeric game id)');
        app.quit();
      }
    } else {
      // --login, or no arguments: the plain portal, so you can log in (the session is kept).
      createPortalWindow();
    }
  });
}

function setKeepAwake(on: boolean) {
  if (on && displayBlockerId === null) {
    displayBlockerId = powerSaveBlocker.start('prevent-display-sleep');
    logger.info('Stream live: keeping the screen awake.');
  } else if (!on && displayBlockerId !== null) {
    powerSaveBlocker.stop(displayBlockerId);
    displayBlockerId = null;
  }
}

function createPortalWindow(targetUrl?: string) {
  if (portalWindow && !portalWindow.webContents.isDestroyed()) {
    if (targetUrl) {
      portalWindow.loadURL(targetUrl);
    }
    portalWindow.focus();
    return;
  }

  const preloadPath = path.join(__dirname, 'preload', 'index.js');
  logger.info(`Launching Portal Window with preload: ${preloadPath}`);

  portalWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    title: 'JioCloudPlay - JioGames Cloud',
    autoHideMenuBar: true,
    backgroundColor: '#05070f',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: preloadPath,
      nodeIntegrationInSubFrames: true, // Enable preload in sub-frames to capture iframe WebRTC streams
      sandbox: false, // Disable sandbox to allow preload script CommonJS require() to function
    },
  });

  // Bypass Content Security Policy (CSP) headers to allow telemetry scripts to execute in the guest context
  portalWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = { ...details.responseHeaders };
    Object.keys(responseHeaders).forEach((header) => {
      if (header.toLowerCase() === 'content-security-policy') {
        delete responseHeaders[header];
      }
    });
    callback({ cancel: false, responseHeaders });
  });

  // Redirect console messages from guest website directly to main electron logs
  portalWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    logger.info(`[Portal Console] [Level ${level}] ${message} (Source: ${sourceId}:${line})`);
  });

  // Intercept gameplay window.open requests and load them in the same window
  portalWindow.webContents.setWindowOpenHandler(({ url }) => {
    logger.info(`Redirecting game session window launch inside same portal window: ${url}`);
    portalWindow?.loadURL(url);
    return { action: 'deny' };
  });

  // Disable visual zooming on the portal window
  portalWindow.webContents.setVisualZoomLevelLimits(1, 1);
  portalWindow.webContents.on('did-finish-load', () => {
    portalWindow?.webContents.setZoomFactor(1.0);
  });

  portalWindow.loadURL(targetUrl || 'https://cloudplay.jiogames.com/');

  // Force close developer tools immediately if opened
  portalWindow.webContents.on('devtools-opened', () => {
    portalWindow?.webContents.closeDevTools();
  });

  portalWindow.once('ready-to-show', () => {
    portalWindow?.show();
    portalWindow?.maximize();
  });

  portalWindow.on('closed', () => {
    portalWindow = null;
  });
}

app.on('will-quit', () => {
  void stopGpuRecording();
  endSession();
  setKeepAwake(false);
  logger.info('App shutting down.');
});

app.on('window-all-closed', () => app.quit());
