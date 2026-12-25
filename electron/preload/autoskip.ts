import { ipcRenderer } from 'electron';
import { settings } from './config';
import { isLive } from './gaming';

// 3b. Auto-skip start screens (fullscreen prompt, "Press any key" banner).
// Games differ in their start screen, so unknown screens are logged for later support.
const autoSkipEnabled = settings.autoSkip;
const autoSkipLast: Record<string, number> = {};
const autoSkipCount: Record<string, number> = {};
let lastUnknownDump = '';

function findByText(re: RegExp, doc: Document = document): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestArea = Infinity;
  doc.querySelectorAll<HTMLElement>('button,[role="button"],a,div,span').forEach((el) => {
    const t = (el.innerText || '').trim();
    if (t.length === 0 || t.length > 40 || !re.test(t)) return;
    const r = el.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    if (r.width * r.height < bestArea) {
      best = el;
      bestArea = r.width * r.height;
    }
  });
  return best;
}

// A button counts only if it is really visible and the topmost thing at its centre.
// Hidden leftovers must never be clicked (that would click into the running game).
function visibleOnTop(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const cs = (el.ownerDocument.defaultView || window).getComputedStyle(el);
  if (cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.5) return null;
  const topEl = el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return topEl && (el === topEl || el.contains(topEl)) ? el : null;
}

function requestClick(key: string, el: HTMLElement, maxTries: number, gap: number, label: string): boolean {
  const now = Date.now();
  if ((autoSkipCount[key] || 0) >= maxTries) return true;
  if (autoSkipLast[key] && now - autoSkipLast[key] <= gap) return true;
  const r = el.getBoundingClientRect();
  // Walk out of same-origin iframes (e.g. the vendor's about:blank player frame) so the
  // click lands at the right place in this frame's viewport.
  let ox = 0;
  let oy = 0;
  let w: Window | null = el.ownerDocument.defaultView;
  while (w && w !== window && w.frameElement) {
    const fr = w.frameElement.getBoundingClientRect();
    ox += fr.left;
    oy += fr.top;
    w = w.parent;
  }
  ipcRenderer.send('autoskip:click', {
    x: r.left + ox + r.width / 2,
    y: r.top + oy + r.height / 2,
    isTop: window === window.top,
    frameUrl: window.location.href,
  });
  autoSkipLast[key] = now;
  autoSkipCount[key] = (autoSkipCount[key] || 0) + 1;
  console.log('JioCloudPlay: auto-skip clicking ' + label + ' (try ' + autoSkipCount[key] + ', ' + (window === window.top ? 'top frame' : 'sub-frame ' + window.location.origin) + ')');
  return true;
}

function dumpUnknown() {
  const now = Date.now();
  if (autoSkipLast.dump && now - autoSkipLast.dump <= 5000) return;
  autoSkipLast.dump = now;
  const items: string[] = [];
  document.querySelectorAll<HTMLElement>('button,[role="button"],a,[class*="play" i]').forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    items.push(`${el.tagName.toLowerCase()}.${(el.className && el.className.toString().slice(0, 40)) || ''}:"${(el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 30)}"@${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)}`);
  });
  const dump = items.join(' | ');
  if (dump && dump !== lastUnknownDump) {
    lastUnknownDump = dump;
    console.log('JioCloudPlay: start-screen elements [' + (window === window.top ? 'top' : window.location.origin) + ']: ' + dump.slice(0, 900));
  }
}

function findInDocs(re: RegExp): HTMLElement | null {
  const docs: Document[] = [document];
  document.querySelectorAll('iframe').forEach((f) => {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      /* cross-origin frame: not reachable from here */
    }
  });
  for (const d of docs) {
    const el = visibleOnTop(findByText(re, d));
    if (el) return el;
  }
  return null;
}

const PLAY_RE = /^(play|play now|start|start game)$/i;

// Some vendors (Blacknut) start sending video while the poster with its Play button is still up, so
// "video is playing" does not mean the poster is gone. Go by the button: keep pressing it while it is
// on top, and once it has gone for good, never press it again. After a stream is up, also stop
// pressing two minutes after the page loaded, so nothing is clicked late in a game.
const PLAY_LIVE_LIMIT_MS = 120000;
const PLAY_GONE_MS = 3000;
const pageStartedAt = Date.now();
let playSeen = false;
let playGoneSince = 0;
let playDismissed = false;

function isRendered(el: HTMLElement): boolean {
  const cs = (el.ownerDocument.defaultView || window).getComputedStyle(el);
  const r = el.getBoundingClientRect();
  return cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity) >= 0.5 &&
    r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight;
}

function anyVideoPlaying(): boolean {
  const docs: Document[] = [document];
  document.querySelectorAll('iframe').forEach((f) => {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      /* cross-origin frame */
    }
  });
  return docs.some((d) => Array.from(d.querySelectorAll('video')).some((v) => !v.paused && v.videoWidth > 0));
}

function autoSkipTick() {
  if (!autoSkipEnabled) return;
  const isTop = window === window.top;
  if (isTop && !/\/(gameplay|play|session)/.test(window.location.pathname)) return;

  // Step 1: the "You need to enter fullscreen" modal (top frame).
  const fsBtn = findInDocs(/^enter fullscreen$/i);
  if (!fsBtn) {
    autoSkipCount.fs = 0; // modal gone: allow it again next time it shows
    // Fallback for narrow windows: the site can draw this modal underneath its background image,
    // so it is in the page but cannot be clicked. Without fullscreen the game then starts with
    // Blacknut's "Back to the game / Exit" menu on top. Send a real click (it only hits the
    // background, but gives the page the user activation fullscreen needs), then press the
    // button programmatically. Skipped once a stream is playing, so it can never click a live game.
    if (isTop && !document.fullscreenElement && !anyVideoPlaying()) {
      const hidden = findByText(/^enter fullscreen$/i);
      if (hidden && isRendered(hidden)) {
        const before = autoSkipCount.fsCovered || 0;
        requestClick('fsCovered', hidden, 3, 2500, 'Enter Fullscreen (covered by page)');
        if ((autoSkipCount.fsCovered || 0) > before) setTimeout(() => hidden.click(), 600);
        return;
      }
    }
  } else {
    const before = autoSkipCount.fs || 0;
    // Once fullscreen is on the dialog is only lingering in the page. Stop pressing after a few
    // tries: the press is a real mouse click, and by now it would land on the game.
    if (!isLive() && !(document.fullscreenElement && before >= 4)) requestClick('fs', fsBtn, 100, 2500, 'Enter Fullscreen');
    const tries = autoSkipCount.fs || 0;
    // The page ignores clicks while it is still busy (for example "Checking Network"), so plain
    // clicks get a long time first. Only if they fail for ~30 s do we ask for fullscreen
    // ourselves: the click still gives this page the user activation it needs. Doing that early
    // would leave the site's own code unaware that fullscreen is on, and its modal would stay up.
    if (isTop && tries > before && tries >= 12 && !document.fullscreenElement) {
      setTimeout(() => {
        if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => undefined);
      }, 600);
    }
    // Block the later steps while the modal is the thing to do. If fullscreen is already on but
    // the modal lingers, give it a few presses, then let the later steps run.
    if (document.fullscreenElement ? tries < 4 : tries < 100) return;
  }

  // Step 2: the Jio banner "Press any key to continue" (top frame).
  if (isTop && /press any key to continue/i.test(document.body?.innerText || '')) {
    const now = Date.now();
    if (!autoSkipLast.key || now - autoSkipLast.key > 4000) {
      ipcRenderer.send('autoskip:key');
      autoSkipLast.key = now;
      console.log('JioCloudPlay: auto-skip sent key for banner');
    }
    return;
  }

  // Step 3: a poster screen with a green "Play" button (some games / vendors), in any frame.
  const playBtn = findInDocs(PLAY_RE);
  const streaming = anyVideoPlaying() || isLive();
  if (playBtn) {
    playSeen = true;
    playGoneSince = 0;
    // The button can appear before the player accepts clicks, so keep retrying for a few minutes.
    // A leftover Play element must not receive clicks meant for the game.
    if (playDismissed || (streaming && Date.now() - pageStartedAt > PLAY_LIVE_LIMIT_MS)) return;
    requestClick('play', playBtn, 60, 3000, 'Play button');
    return;
  }
  if (playSeen && streaming) {
    playGoneSince = playGoneSince || Date.now();
    if (Date.now() - playGoneSince >= PLAY_GONE_MS) playDismissed = true;
  }

  // Unknown screen: log what is visible so a new variant can be supported.
  dumpUnknown();
}

if (window !== window.top) {
  console.log('JioCloudPlay: preload active in sub-frame ' + window.location.href.slice(0, 120));
}
setInterval(autoSkipTick, 400);
