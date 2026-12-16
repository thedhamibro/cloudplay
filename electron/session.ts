import { app, ipcMain } from 'electron';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { cacheDir, loadSettings } from './settings';
import { logger } from './logger';
import { gpuRecordingOn, startGpuRecording, stopGpuRecording } from './gpurec';

// IPC handlers for what the game page asks the main process to do: trusted input for the
// auto-skip, the settings read, and writing recordings and screenshots to disk.
// `gameId` is the --game id (if any), used to name files after the real game.
export function registerSessionIpc(gameId: string | null): void {
  ipcMain.on('autoskip:click', async (event, p: { x: number; y: number; isTop?: boolean; frameUrl?: string }) => {
    const wc = event.sender;
    if (wc.isDestroyed()) return;
    let ox = 0;
    let oy = 0;
    // A click requested from a sub-frame is in that frame's coordinates; add the iframe's offset.
    if (p.isTop === false) {
      try {
        const off = (await wc.mainFrame.executeJavaScript(
          `(() => { const u = ${JSON.stringify(p.frameUrl || '')}; const fs = [...document.querySelectorAll('iframe')];` +
          ` const f = fs.find((i) => i.src === u) || fs[0]; if (!f) return null;` +
          ` const r = f.getBoundingClientRect(); return { x: r.left, y: r.top }; })()`
        )) as { x: number; y: number } | null;
        if (off) {
          ox = off.x;
          oy = off.y;
        }
      } catch (err) {
        logger.warn(`Auto-skip: could not read iframe offset: ${err}`);
      }
    }
    const x = Math.round(p.x + ox);
    const y = Math.round(p.y + oy);
    // Pace the events like a real mouse. Sent in the same instant, pages whose buttons re-render on
    // hover can miss the press and ignore the click.
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    await pause(120);
    if (wc.isDestroyed()) return;
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    await pause(70);
    if (wc.isDestroyed()) return;
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    logger.info(`Auto-skip: clicked at ${x},${y} (frame offset ${ox},${oy})`);
  });

  // Game name for file names. Vendor players (e.g. Ubitus "Gungnir") report their own page title, so
  // when the game was started with --game, look the real name up in the catalog cache.
  function gameNameForFiles(hint: string): string {
    const directGameId = gameId;
    if (directGameId) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(cacheDir(), 'catalog.json'), 'utf8'));
        const g = (data.games as Array<{ id: number; name: string }>).find((x) => String(x.id) === directGameId);
        if (g && g.name) return g.name;
      } catch {
        /* no catalog yet: fall back to the page's title */
      }
    }
    return hint;
  }

  ipcMain.on('jcp:settings', (event) => {
    event.returnValue = loadSettings();
  });

  // Recording: the page streams MediaRecorder chunks here and they are appended to a file as they
  // arrive, so a long session does not build up in memory.
  let recStream: fs.WriteStream | null = null;
  let recPath = '';

  ipcMain.handle('rec:start', (_event, hint: string) => {
    try {
      if (recStream) {
        recStream.end();
        recStream = null;
      }
      const dir = loadSettings().recordDir || path.join(app.getPath('videos'), 'JCloudPlay');
      fs.mkdirSync(dir, { recursive: true });
      const safe = (gameNameForFiles(hint) || 'session').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'session';
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      recPath = path.join(dir, `${safe}-${stamp}.webm`);
      recStream = fs.createWriteStream(recPath);
      logger.info(`Recording started: ${recPath}`);
      return recPath;
    } catch (err) {
      logger.error(`Could not start recording: ${err}`);
      return null;
    }
  });

  // GPU recording (wf-recorder). null tells the page to use the built-in recorder instead.
  ipcMain.handle('rec:gpu-start', async (_event, hint: string) => {
    try {
      const s = loadSettings();
      if (s.recordEngine !== 'gpu') return null;
      const dir = s.recordDir || path.join(app.getPath('videos'), 'JCloudPlay');
      fs.mkdirSync(dir, { recursive: true });
      const safe = (gameNameForFiles(hint) || 'session').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'session';
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      return await startGpuRecording({ file: path.join(dir, `${safe}-${stamp}.mkv`), bitrateMbps: s.bitrateMbps, height: s.recordHeight, fps: s.recordFps });
    } catch (err) {
      logger.error(`GPU recording failed: ${err}`);
      return null;
    }
  });
  ipcMain.handle('rec:gpu-stop', async () => {
    await stopGpuRecording();
    return !gpuRecordingOn();
  });

  ipcMain.handle('shot:save', (_event, hint: string, buf: Uint8Array) => {
    try {
      const dir = loadSettings().screenshotDir || path.join(app.getPath('pictures'), 'JCloudPlay');
      fs.mkdirSync(dir, { recursive: true });
      const safe = (gameNameForFiles(hint) || 'session').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'session';
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      const file = path.join(dir, `${safe}-${stamp}.png`);
      fs.writeFileSync(file, Buffer.from(buf));
      logger.info(`Screenshot saved: ${file}`);
      return file;
    } catch (err) {
      logger.error(`Could not save screenshot: ${err}`);
      return null;
    }
  });

  ipcMain.on('rec:chunk', (_event, buf: Uint8Array) => {
    if (recStream) recStream.write(Buffer.from(buf));
  });

  ipcMain.on('rec:stop', () => {
    if (recStream) {
      const done = recPath;
      recStream.end(() => {
        // MediaRecorder output has no duration or seek index. A stream-copy remux to Matroska fixes that
        // (fast, no re-encode; the WebM muxer rejects H264). If ffmpeg is missing the raw file is kept.
        const mkv = done.replace(/\.webm$/, '.mkv');
        execFile('ffmpeg', ['-v', 'error', '-y', '-i', done, '-c', 'copy', mkv], (err) => {
          if (!err && fs.existsSync(mkv)) {
            try { fs.rmSync(done); } catch { /* keep both */ }
            logger.info(`Recording saved: ${mkv}`);
          } else {
            try { fs.rmSync(mkv, { force: true }); } catch { /* ignore */ }
            logger.info(`Recording saved: ${done} (not remuxed)`);
          }
        });
      });
      recStream = null;
    }
  });

  ipcMain.on('autoskip:key', (event) => {
    const wc = event.sender;
    if (wc.isDestroyed()) return;
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
    logger.info('Auto-skip: sent Enter');
  });

}
