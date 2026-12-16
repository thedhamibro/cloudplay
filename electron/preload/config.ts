import { ipcRenderer } from 'electron';

// Settings from ~/.config/jcloudplay/settings.json, read once from the main process.
export interface Settings { autoSkip: boolean; hudOnStart: boolean; bitrateMbps: number; lowLatency?: boolean; recordEngine?: string; recordHeight?: number; recordFps?: number }
function read(): Settings {
  try {
    return ipcRenderer.sendSync('jcp:settings') as Settings;
  } catch {
    return { autoSkip: true, hudOnStart: false, bitrateMbps: 8 };
  }
}
export const settings = read();
