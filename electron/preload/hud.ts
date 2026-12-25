import { settings } from './config';

let hudEl: HTMLDivElement | null = null;
let hudVisible = false;

export function hudHost(): HTMLElement {
  return (document.fullscreenElement as HTMLElement) || document.documentElement;
}

function ensureHud(): HTMLDivElement {
  if (!hudEl) {
    hudEl = document.createElement('div');
    hudEl.style.cssText =
      'position:fixed;top:12px;right:12px;z-index:2147483647;pointer-events:none;' +
      'background:rgba(0,0,0,.72);color:#e8f5ec;font:12px/1.5 ui-monospace,monospace;' +
      'padding:8px 10px;border-radius:8px;border:1px solid rgba(34,197,94,.45);white-space:pre;';
    hudEl.textContent = 'JioCloudPlay HUD\nwaiting for stats...';
  }
  const host = hudHost();
  if (hudEl.parentElement !== host) host.appendChild(hudEl);
  return hudEl;
}

export function toggleHud() {
  hudVisible = !hudVisible;
  if (hudVisible) {
    ensureHud();
  } else if (hudEl) {
    hudEl.remove();
  }
}

document.addEventListener('fullscreenchange', () => {
  if (hudVisible) ensureHud();
});

// "Show HUD on start" setting: turned on once, when the first stream stats arrive (so it does not
// sit over the Jio browsing pages). Top frame only, so iframes do not draw a second HUD.
let hudAutoPending = settings.hudOnStart && window === window.top;

export function updateHud(s: {
  rtt: number | null; jitter: number | null; packetLossRate: number | null; bitrate: number | null;
  fps: number | null; resolution: string; codec: string; droppedFrames: number;
  decodeTime: number; decoderType: string; freezeCount: number;
}) {
  if (hudAutoPending) {
    hudAutoPending = false;
    if (!hudVisible) toggleHud();
  }
  if (!hudVisible) return;
  const f = (v: number | null, d = 0, unit = '') => (v === null || v === undefined ? '--' : v.toFixed(d) + unit);
  ensureHud().textContent =
    `JioCloudPlay HUD\n` +
    `Ping    ${f(s.rtt, 0, ' ms')}\n` +
    `Jitter  ${f(s.jitter, 1, ' ms')}\n` +
    `Loss    ${f(s.packetLossRate, 2, ' %')}\n` +
    `Bitrate ${f(s.bitrate, 1, ' Mbps')}\n` +
    `FPS     ${f(s.fps, 0)}\n` +
    `Res     ${s.resolution || '--'}  ${s.codec || ''}\n` +
    `Decode  ${f(s.decodeTime, 1, ' ms')} (${s.decoderType || '--'})\n` +
    `Dropped ${s.droppedFrames}  Freezes ${s.freezeCount}`;
}
