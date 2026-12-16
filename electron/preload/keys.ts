import { ipcRenderer } from 'electron';
import { isLive } from './gaming';
import { toggleHud } from './hud';
import { takeScreenshot, toggleRecording } from './record';

const CURSOR_HIDE_MS = 3000;
let lastMouseMoveTime = Date.now();
let cursorHidden = false;

function onGameKeyDown(e: KeyboardEvent) {
  // Capture F11 key to toggle fullscreen manually at any time
  if (e.key === 'F11') {
    e.preventDefault();
    ipcRenderer.send('window:toggle-fullscreen');
    return;
  }

  const isCtrl = e.ctrlKey;
  const isAlt = e.altKey;
  const key = e.key.toUpperCase();

  if (isCtrl && e.shiftKey && key === 'P') {
    e.preventDefault();
    e.stopPropagation();
    void takeScreenshot();
    return;
  }

  // Toggle recording. Must come before the reload-key block, which would swallow Ctrl+Shift+R.
  if (isCtrl && e.shiftKey && key === 'R') {
    e.preventDefault();
    e.stopPropagation();
    toggleRecording();
    return;
  }

  // Toggle the in-page stats HUD (works on Wayland, unlike Electron globalShortcut)
  if (isCtrl && e.shiftKey && key === 'O') {
    e.preventDefault();
    e.stopPropagation();
    toggleHud();
    return;
  }

  // A. ALWAYS block native browser commands (Reload, Zoom, Printing, Save-As, Select-All)
  const isZoomKey = isCtrl && (key === '=' || key === '+' || key === '-' || key === '0');
  const isReloadKey = (e.key === 'F5') || (isCtrl && key === 'R');
  const isBrowserShortcuts =
    isZoomKey ||
    isReloadKey ||
    (isCtrl && key === 'A') || // Select All
    (isCtrl && key === 'P') || // Print
    (isCtrl && key === 'S');   // Save

  if (isBrowserShortcuts) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  // B. Block disruptive gaming shortcuts ONLY if Gaming Mode and blocking are active
  if (!isLive()) return;

  const isGamingShortcuts =
    (isCtrl && key === 'W') || // Close Tab
    (isAlt && e.key === 'ArrowLeft') || // Back
    (isAlt && e.key === 'ArrowRight'); // Forward

  if (isGamingShortcuts) {
    e.preventDefault();
    e.stopPropagation();
  }
}

window.addEventListener('keydown', onGameKeyDown, true);

// Keyboard focus often sits inside a same-origin iframe (the vendor's player), and key events
// there never reach this window. Attach the same handler to each iframe window as it appears.
const keyFrames = new WeakSet<Window>();
function attachKeysToFrames() {
  document.querySelectorAll('iframe').forEach((f) => {
    try {
      const w = f.contentWindow;
      if (w && !keyFrames.has(w)) {
        w.addEventListener('keydown', onGameKeyDown as EventListener, true);
        keyFrames.add(w);
      }
    } catch {
      /* cross-origin frame */
    }
  });
}
setInterval(attachKeysToFrames, 300);

// 5. Cursor auto-hiding logic
function handleMouseMove() {
  lastMouseMoveTime = Date.now();
  if (cursorHidden) {
    document.body.style.cursor = 'default';
    cursorHidden = false;
  }
}

window.addEventListener('mousemove', handleMouseMove);
window.addEventListener('keydown', handleMouseMove);

setInterval(() => {
  if (!isLive() || cursorHidden) return;

  if (Date.now() - lastMouseMoveTime > CURSOR_HIDE_MS) {
    document.body.style.cursor = 'none';
    cursorHidden = true;
  }
}, 500);
