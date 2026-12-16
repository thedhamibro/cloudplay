import * as fs from 'fs';
import * as path from 'path';
import { configDir } from './settings';
import { logger } from './logger';

// Playtime: a session is the time a stream is live (stats arriving). Finished sessions are appended
// to ~/.config/jcloudplay/playtime.jsonl, one JSON object per line:
//   {"id":4341,"start":<epoch ms>,"end":<epoch ms>,"secs":<n>}
// While a session runs, playtime-active.json is refreshed every 30 s. If the app is killed, the
// next start finishes that session at the last refresh, so a crash loses at most 30 s.
// JCP_PLAYTIME_DIR moves both files (for tests, so they never touch the real history).
const dir = () => process.env.JCP_PLAYTIME_DIR || configDir();
const logFile = () => path.join(dir(), 'playtime.jsonl');
const activeFile = () => path.join(dir(), 'playtime-active.json');
const MIN_SECS = 10; // ignore blips such as a stream that dropped right after it started
const BEAT_MS = 30000;

interface Active {
  id: number;
  start: number;
  last: number;
  pid: number;
}

let active: Active | null = null;
let beat: NodeJS.Timeout | null = null;

function writeActive(): void {
  if (!active) return;
  active.last = Date.now();
  try {
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(activeFile(), JSON.stringify(active));
  } catch (err) {
    logger.warn(`Playtime: could not write the active session (${err})`);
  }
}

function finish(a: Active, end: number): void {
  const secs = Math.round((end - a.start) / 1000);
  try {
    fs.rmSync(activeFile(), { force: true });
  } catch {
    /* nothing to remove */
  }
  if (secs < MIN_SECS) return;
  try {
    fs.mkdirSync(dir(), { recursive: true });
    fs.appendFileSync(logFile(), JSON.stringify({ id: a.id, start: a.start, end, secs }) + '\n');
    logger.info(`Playtime: game ${a.id}, ${Math.floor(secs / 60)} min ${secs % 60} s recorded.`);
  } catch (err) {
    logger.warn(`Playtime: could not record the session (${err})`);
  }
}

// A previous run that was killed leaves its active file behind. Finish it, unless that process is
// still alive (another window of ours is playing).
export function recoverPlaytime(): void {
  let a: Active;
  try {
    a = JSON.parse(fs.readFileSync(activeFile(), 'utf8')) as Active;
  } catch {
    return;
  }
  if (a.pid !== process.pid) {
    try {
      process.kill(a.pid, 0);
      return;
    } catch {
      /* not running */
    }
  }
  finish(a, a.last);
}

export function startSession(id: number): void {
  if (active && active.id === id) return;
  if (active) endSession();
  active = { id, start: Date.now(), last: Date.now(), pid: process.pid };
  writeActive();
  beat = setInterval(writeActive, BEAT_MS);
}

// `at` lets the caller back-date the end: the stream is declared over some seconds after the last stats.
export function endSession(at: number = Date.now()): void {
  if (!active) return;
  if (beat) clearInterval(beat);
  beat = null;
  const a = active;
  active = null;
  finish(a, Math.max(a.start, at));
}
