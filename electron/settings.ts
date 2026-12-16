import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// User settings shared with the launcher: ~/.config/jcloudplay/settings.json. Read fresh on each
// use, so edits apply to the next recording or screenshot without restarting. Bad values fall back.
export interface Settings {
  autoSkip: boolean;
  hudOnStart: boolean;
  bitrateMbps: number;
  lowLatency: boolean;
  fastLaunch: boolean;
  recordEngine: 'gpu' | 'software'; // gpu = wf-recorder + VAAPI, software = in-app MediaRecorder
  recordHeight: number; // 0 = native, else the recorded height in pixels
  recordFps: number; // 0 = same as the stream
  recordDir: string;
  screenshotDir: string;
}

export const configDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'jcloudplay');
export const cacheDir = () => path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'jcloudplay');

export function loadSettings(): Settings {
  const def: Settings = { autoSkip: true, hudOnStart: false, bitrateMbps: 8, lowLatency: false, fastLaunch: true, recordEngine: 'gpu', recordHeight: 0, recordFps: 0, recordDir: '', screenshotDir: '' };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(configDir(), 'settings.json'), 'utf8'));
    const expand = (p: unknown) => (typeof p === 'string' && p.trim() ? p.trim().replace(/^~(?=$|\/)/, os.homedir()) : '');
    const mbps = Number(raw.bitrateMbps);
    return {
      autoSkip: typeof raw.autoSkip === 'boolean' ? raw.autoSkip : def.autoSkip,
      hudOnStart: typeof raw.hudOnStart === 'boolean' ? raw.hudOnStart : def.hudOnStart,
      bitrateMbps: Number.isFinite(mbps) ? Math.min(40, Math.max(1, mbps)) : def.bitrateMbps,
      lowLatency: typeof raw.lowLatency === 'boolean' ? raw.lowLatency : def.lowLatency,
      recordEngine: raw.recordEngine === 'software' ? 'software' : 'gpu',
      recordHeight: [0, 1080, 720, 540, 480].includes(Number(raw.recordHeight)) ? Number(raw.recordHeight) : 0,
      recordFps: [0, 60, 30, 24].includes(Number(raw.recordFps)) ? Number(raw.recordFps) : 0,
      fastLaunch: typeof raw.fastLaunch === 'boolean' ? raw.fastLaunch : def.fastLaunch,
      recordDir: expand(raw.recordDir),
      screenshotDir: expand(raw.screenshotDir),
    };
  } catch {
    return def;
  }
}
