import { ipcRenderer } from 'electron';
import { settings } from './config';
import { hudHost } from './hud';

// 7. Recording (Ctrl+Shift+R). Records the live game MediaStream (video + audio) with
// MediaRecorder and streams the chunks to the main process, which writes the file.
let recorder: MediaRecorder | null = null;
let recStartedAt = 0;
let recTick: ReturnType<typeof setInterval> | undefined;
let recBadge: HTMLDivElement | null = null;
let recFlashUntil = 0;
let recSending: Promise<void> = Promise.resolve();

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
  const live = recorder !== null;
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
  if (!recorder) return;
  const r = recorder;
  recorder = null;
  if (recTick) clearInterval(recTick);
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
  const stream = video.srcObject as MediaStream;
  const mime = ['video/webm;codecs=h264,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
  if (!mime) {
    flashRecMessage('Recording not supported here');
    return;
  }
  const hint = (document.title || 'session').replace(/\s*[-|].*$/, '');
  const filePath: string | null = await ipcRenderer.invoke('rec:start', hint);
  if (!filePath) {
    flashRecMessage('Could not create the recording file');
    return;
  }
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: Math.round(settings.bitrateMbps * 1_000_000), audioBitsPerSecond: 128_000 });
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
  stream.getVideoTracks()[0]?.addEventListener('ended', stopRecording);
  recorder = rec;
  recStartedAt = Date.now();
  rec.start(2000);
  recTick = setInterval(renderRecBadge, 500);
  renderRecBadge();
  console.log('JCloudPlay: recording started (' + mime + ') -> ' + filePath);
}

export function toggleRecording() {
  if (recorder) stopRecording();
  else void startRecording();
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
    console.warn('JCloudPlay: screenshot failed', e);
    flashRecMessage('Screenshot failed');
  }
}
