import { ChildProcess, execFile, spawn } from 'child_process';
import * as fs from 'fs';
import { logger } from './logger';

// GPU recording: wf-recorder captures the game window's screen area and encodes it on the Intel iGPU
// (VAAPI H.264), so the CPU stays free for the stream. It records what is on screen, so the game window
// must be visible and system audio (the default output's monitor) is what you hear.
let proc: ChildProcess | null = null;
let outFile = '';
let startedAt = 0;

const run = (cmd: string, args: string[]) =>
  new Promise<string>((resolve) => execFile(cmd, args, { timeout: 4000 }, (err, out) => resolve(err ? '' : String(out).trim())));

// Hyprland reports the window in logical pixels. `scale` is its monitor's scale, so h * scale is the pixels recorded.
async function windowGeometry(): Promise<{ x: number; y: number; w: number; h: number; scale: number } | null> {
  const raw = await run('hyprctl', ['clients', '-j']);
  try {
    const c = (JSON.parse(raw) as Array<{ pid: number; at: number[]; size: number[]; hidden?: boolean; monitor: number }>).find((w) => w.pid === process.pid);
    if (!c || c.hidden) return null;
    const mons = JSON.parse(await run('hyprctl', ['monitors', '-j'])) as Array<{ id: number; scale: number }>;
    const scale = mons.find((m) => m.id === c.monitor)?.scale ?? 1;
    return { x: c.at[0], y: c.at[1], w: c.size[0], h: c.size[1], scale };
  } catch {
    return null;
  }
}

export const gpuRecordingAvailable = async (): Promise<boolean> =>
  (await run('wf-recorder', ['--version'])) !== '' && fs.existsSync('/dev/dri/renderD128') && (await windowGeometry()) !== null;

export interface GpuOptions { file: string; bitrateMbps: number; height: number; fps: number }

// Resolves to the file path once wf-recorder is running, or null (the caller falls back to the built-in recorder).
export async function startGpuRecording(o: GpuOptions): Promise<string | null> {
  if (proc) return null;
  const g = await windowGeometry();
  if (!g || !fs.existsSync('/dev/dri/renderD128')) return null;
  const sink = await run('pactl', ['get-default-sink']);
  // Scale on the GPU. Width follows the window's aspect ratio, rounded to an even number.
  let filter = 'scale_vaapi=format=nv12';
  if (o.height > 0 && o.height < Math.round(g.h * g.scale)) {
    const w = Math.round((g.w * o.height) / g.h / 2) * 2;
    filter = `scale_vaapi=w=${w}:h=${o.height}:format=nv12`;
  }
  const args = ['-y', '-f', o.file, '-g', `${g.x},${g.y} ${g.w}x${g.h}`, '-c', 'h264_vaapi', '-d', '/dev/dri/renderD128', '-F', filter, '-p', `b=${Math.round(o.bitrateMbps * 1_000_000)}`];
  if (o.fps > 0) args.push('-r', String(o.fps));
  if (sink) args.push(`--audio=${sink}.monitor`, '--audio-backend=pipewire');
  const p = spawn('wf-recorder', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr?.on('data', (d) => (err += String(d)));
  const failed = await new Promise<boolean>((resolve) => {
    p.once('exit', () => resolve(true));
    setTimeout(() => resolve(false), 1200);
  });
  if (failed) {
    logger.warn(`GPU recording did not start: ${err.trim().slice(-300)}`);
    return null;
  }
  proc = p;
  outFile = o.file;
  startedAt = Date.now();
  p.once('exit', (code) => {
    logger.info(`GPU recording finished (exit ${code}): ${outFile}`);
    if (proc === p) proc = null;
  });
  logger.info(`GPU recording started: ${o.file} (${args.join(' ')})`);
  return o.file;
}

export const gpuRecordingOn = () => proc !== null;
export const gpuRecordingElapsed = () => (proc ? Date.now() - startedAt : 0);

// SIGINT lets wf-recorder finish the file properly. Resolves when it has exited.
export function stopGpuRecording(): Promise<void> {
  const p = proc;
  if (!p) return Promise.resolve();
  return new Promise((resolve) => {
    p.once('exit', () => resolve());
    p.kill('SIGINT');
    setTimeout(() => {
      if (proc === p) p.kill('SIGKILL');
    }, 8000);
  });
}
