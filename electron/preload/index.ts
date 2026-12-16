// Runs in the game page (and its sub-frames) before the site's own scripts.
import './config';
import { injectHook } from './hook';
import { parseAndSendStats } from './stats';
import './hud';
import './record';
import './autoskip';
import './keys';

injectHook();

// The hook runs in the page's own world and posts WebRTC stats here once a second.
window.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'JCLOUDPLAY_WEBRTC_STATS') {
    parseAndSendStats(event.data.stats, event.data.pc || 0);
  }
});

// No right-click menu, and no text selection outside inputs.
window.addEventListener('contextmenu', (e) => e.preventDefault(), true);
window.addEventListener('DOMContentLoaded', () => {
  const style = document.createElement('style');
  style.textContent =
    '* { user-select: none !important; -webkit-user-select: none !important; }' +
    'input, textarea, [contenteditable="true"] { user-select: text !important; -webkit-user-select: text !important; }';
  document.head.appendChild(style);
});
