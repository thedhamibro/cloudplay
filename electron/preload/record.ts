import { ipcRenderer } from 'electron';
import { hudHost } from './hud';

// 7. Recording (Ctrl+Shift+R). Records the live game MediaStream (video + audio) with
// MediaRecorder and streams the chunks to the main process, which writes the file.
let recorder: MediaRecorder | null = null;
let recStartedAt = 0;
let recTick: ReturnType<typeof setInterval> | undefined;
let recBadge: HTMLDivElement | null = null;
let recFlashUntil = 0;
let recSending: Promise<void> = Promise.resolve();
let gpuRec = false; // recording through wf-recorder in the main process
let stopCanvas: (() => void) | null = null;

function findGameVideo(): HTMLVideoElement | null {
  const docs: Document[] = [document];
  document.querySelectorAll('iframe').forEach((f) => {
    try {
      if (f.contentDocument) docs.push(f.contentDocument);
    } catch {
      /* cross-origin frame */
    }
  });
  let best: HTMLVideoElement | null = null;
  let bestArea = 0;
  docs.forEach((d) => {
    d.querySelectorAll('video').forEach((v) => {
      const s = v.srcObject as MediaStream | null;
      const area = (v.videoWidth || 0) * (v.videoHeight || 0);
      if (s && typeof s.getVideoTracks === 'function' && s.getVideoTracks().length > 0 && area > bestArea) {
        best = v;
        bestArea = area;
      }
    });
  });
  return best;
}

function renderRecBadge() {
  const live = recorder !== null || (gpuRec && Date.now() < recFlashUntil);
  const flashing = Date.now() < recFlashUntil;
  if (!live && !flashing) {
    if (recBadge) recBadge.remove();
    recBadge = null;
    return;
  }
  if (!recBadge) {
    recBadge = document.createElement('div');
    recBadge.style.cssText =
      'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;' +
      'background:rgba(0,0,0,.72);color:#fff;font:12px/1.5 ui-monospace,monospace;padding:4px 10px;' +
      'border-radius:999px;border:1px solid rgba(239,68,68,.6);white-space:pre;';
  }
  const host = hudHost();
  if (recBadge.parentElement !== host) host.appendChild(recBadge);
  if (live) {
    const s = Math.floor((Date.now() - recStartedAt) / 1000);
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    recBadge.textContent = `● REC ${mm}:${ss}`;
  }
}

function flashRecMessage(text: string) {
  recFlashUntil = Date.now() + 3500;
  renderRecBadge();
  if (recBadge) recBadge.textContent = text;
  setTimeout(renderRecBadge, 3600);
}

function stopRecording() {
  if (gpuRec) {
    gpuRec = false;
    if (recTick) clearInterval(recTick);
    void ipcRenderer.invoke('rec:gpu-stop').then(() => flashRecMessage('Recording saved'));
    return;
  }
  if (!recorder) return;
  const r = recorder;
  recorder = null;
  if (recTick) clearInterval(recTick);
  if (stopCanvas) stopCanvas();
  stopCanvas = null;
  try {
    if (r.state !== 'inactive') r.stop();
  } catch {
    /* already stopped */
  }
}

async function startRecording() {
  const video = findGameVideo();
  if (!video || !video.srcObject) {
    flashRecMessage('No live game video to record');
    return;
  }
  const cfg = ipcRenderer.sendSync('jcp:settings') as { recordEngine?: string; recordHeight?: number; recordFps?: number; bitrateMbps: number };
  const hint = (document.title || 'session').replace(/\s*[-|].*$/, '');
  if (cfg.recordEngine !== 'software') {
    const file: string | null = await ipcRenderer.invoke('rec:gpu-start', hint);
    if (file) {
      gpuRec = true;
      recStartedAt = Date.now();
      // The screen is what gets recorded, so show the badge only briefly: it would otherwise be in the video.
      recFlashUntil = Date.now() + 3000;
      renderRecBadge();
      recTick = setInterval(renderRecBadge, 500);
      setTimeout(() => {
        if (recTick) clearInterval(recTick);
        recBadge?.remove();
        recBadge = null;
      }, 3000);
      console.log('JioCloudPlay: GPU recording started -> ' + file);
      return;
    }
    flashRecMessage('GPU recording unavailable, using the built-in recorder');
  }
  let stream = video.srcObject as MediaStream;
  stopCanvas = null;
  const wantH = cfg.recordHeight || 0;
  const wantFps = cfg.recordFps || 0;
  if ((wantH && wantH < video.videoHeight) || wantFps) {
    // Scale or limit the frame rate by drawing the video onto a smaller canvas and recording that.
    const h = wantH && wantH < video.videoHeight ? wantH : video.videoHeight;
    const w = Math.round((video.videoWidth * h) / video.videoHeight / 2) * 2;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: false })!;
    const fps = wantFps || 60;
    const timer = setInterval(() => ctx.drawImage(video, 0, 0, w, h), Math.round(1000 / fps));
    stopCanvas = () => clearInterval(timer);
    const scaled = canvas.captureStream(fps);
    stream.getAudioTracks().forEach((t) => scaled.addTrack(t));
    stream = scaled;
  }
  const mime = ['video/webm;codecs=h264,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
  if (!mime) {
    flashRecMessage('Recording not supported here');
    return;
  }
  const filePath: string | null = await ipcRenderer.invoke('rec:start', hint);
  if (!filePath) {
    flashRecMessage('Could not create the recording file');
    return;
  }
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: Math.round(cfg.bitrateMbps * 1_000_000), audioBitsPerSecond: 128_000 });
  recSending = Promise.resolve();
  rec.ondataavailable = (ev: BlobEvent) => {
    // Chain the sends so chunks reach the file in order and the last one lands before stop.
    recSending = recSending.then(async () => {
      if (ev.data && ev.data.size > 0) {
        ipcRenderer.send('rec:chunk', new Uint8Array(await ev.data.arrayBuffer()));
      }
    });
  };
  rec.onstop = () => {
    recSending.then(() => {
      ipcRenderer.send('rec:stop');
      flashRecMessage('Recording saved');
    });
  };
  (video.srcObject as MediaStream).getVideoTracks()[0]?.addEventListener('ended', stopRecording);
  recorder = rec;
  recStartedAt = Date.now();
  rec.start(2000);
  recTick = setInterval(renderRecBadge, 500);
  renderRecBadge();
  console.log('JioCloudPlay: recording started (' + mime + ') -> ' + filePath);
}

// Starting can take a while (a screen share picker), so ignore further presses until it is done.
let starting = false;

export function toggleRecording() {
  if (recorder || gpuRec) stopRecording();
  else if (!starting) {
    starting = true;
    void startRecording().finally(() => (starting = false));
  }
}

window.addEventListener('beforeunload', stopRecording);

// 8. Screenshot (Ctrl+Shift+P): draw the current game frame to a canvas and save it as PNG.
export async function takeScreenshot() {
  const video = findGameVideo();
  if (!video || !video.videoWidth) {
    flashRecMessage('No live game video to capture');
    return;
  }
  try {
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d')!.drawImage(video, 0, 0, c.width, c.height);
    const blob: Blob | null = await new Promise((res) => c.toBlob(res, 'image/png'));
    if (!blob) throw new Error('toBlob failed');
    const hint = (document.title || 'session').replace(/\s*[-|].*$/, '');
    const saved: string | null = await ipcRenderer.invoke('shot:save', hint, new Uint8Array(await blob.arrayBuffer()));
    flashRecMessage(saved ? 'Screenshot saved' : 'Could not save screenshot');
  } catch (e) {
    console.warn('JioCloudPlay: screenshot failed', e);
    flashRecMessage('Screenshot failed');
  }
}
