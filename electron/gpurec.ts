import { ChildProcess, execFile, spawn } from 'child_process';
import * as fs from 'fs';
import { BrowserWindow, screen } from 'electron';
import * as path from 'path';
import { logger } from './logger';
import { configDir } from './settings';

// GPU recording: capture the game window's screen area and encode it on the Intel iGPU (VAAPI H.264),
// so the CPU stays free for the stream. wf-recorder does this on Hyprland, ffmpeg (x11grab) on X11.
// Where neither works (GNOME, KDE, NVIDIA), gpu-screen-recorder is used if it is installed.
// The first two record what is on screen, so the game window must be visible. All of them record
// system audio (the default output).
let proc: ChildProcess | null = null;
let pending: ChildProcess | null = null; // started, not yet confirmed to be recording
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

const RENDER_NODE = '/dev/dri/renderD128';
const X11_DEFAULT_FPS = 30; // x11grab copies every frame through the CPU, so "same as the stream" stays modest

// The game window's area in screen pixels, cut to the screen (x11grab refuses anything outside it).
// Sizes are rounded down to even numbers for H.264.
function x11Geometry(): { x: number; y: number; w: number; h: number } | null {
  const win = BrowserWindow.getAllWindows().find((w) => w.isVisible() && !w.isMinimized());
  if (!win) return null;
  const b = win.getContentBounds();
  const s = screen.getDisplayMatching(b).scaleFactor;
  const all = screen.getAllDisplays().map((d) => d.bounds);
  const right = Math.round(Math.max(...all.map((d) => d.x + d.width)) * s);
  const bottom = Math.round(Math.max(...all.map((d) => d.y + d.height)) * s);
  const x = Math.max(0, Math.round(b.x * s));
  const y = Math.max(0, Math.round(b.y * s));
  const w = (Math.min(right, Math.round((b.x + b.width) * s)) - x) & ~1;
  const h = (Math.min(bottom, Math.round((b.y + b.height) * s)) - y) & ~1;
  return w >= 64 && h >= 64 ? { x, y, w, h } : null;
}

export interface GpuOptions { file: string; bitrateMbps: number; height: number; fps: number }
interface Recorder { cmd: string; args: string[] }

// wf-recorder (Hyprland only, it needs hyprctl for the window position) or ffmpeg (X11).
async function screenAreaRecorder(o: GpuOptions): Promise<Recorder | null> {
  if (!fs.existsSync(RENDER_NODE)) return null;
  const wayland = !!process.env.WAYLAND_DISPLAY;
  const g = wayland ? await windowGeometry() : x11Geometry();
  if (!g) return null;
  const sink = await run('pactl', ['get-default-sink']);
  const pixelH = wayland ? Math.round(g.h * (g as { scale?: number }).scale!) : g.h;
  // Scale on the GPU. Width follows the window's aspect ratio, rounded to an even number.
  let filter = 'scale_vaapi=format=nv12';
  if (o.height > 0 && o.height < pixelH) {
    const w = Math.round((g.w * o.height) / g.h / 2) * 2;
    filter = `scale_vaapi=w=${w}:h=${o.height}:format=nv12`;
  }
  const bitrate = String(Math.round(o.bitrateMbps * 1_000_000));
  if (wayland) {
    const args = ['-y', '-f', o.file, '-g', `${g.x},${g.y} ${g.w}x${g.h}`, '-c', 'h264_vaapi', '-d', RENDER_NODE, '-F', filter, '-p', `b=${bitrate}`];
    if (o.fps > 0) args.push('-r', String(o.fps));
    if (sink) args.push(`--audio=${sink}.monitor`, '--audio-backend=pipewire');
    return { cmd: 'wf-recorder', args };
  }
  const args = ['-y', '-nostdin', '-loglevel', 'error', '-init_hw_device', `vaapi=va:${RENDER_NODE}`, '-filter_hw_device', 'va',
    '-f', 'x11grab', '-framerate', String(o.fps || X11_DEFAULT_FPS), '-video_size', `${g.w}x${g.h}`, '-i', `${process.env.DISPLAY}+${g.x},${g.y}`];
  if (sink) args.push('-f', 'pulse', '-i', `${sink}.monitor`);
  args.push('-vf', `hwupload,${filter}`, '-c:v', 'h264_vaapi', '-b:v', bitrate);
  if (sink) args.push('-c:a', 'aac', '-b:a', '128k');
  args.push(o.file);
  return { cmd: 'ffmpeg', args };
}

// gpu-screen-recorder. On Wayland it asks through the desktop's screen share picker (the choice is
// remembered), on X11 it takes the game window itself.
function gsrRecorder(o: GpuOptions): Recorder | null {
  let capture: string[];
  if (process.env.WAYLAND_DISPLAY) {
    capture = ['-w', 'portal', '-restore-portal-session', 'yes', '-portal-session-token-filepath', path.join(configDir(), 'gsr-portal-token')];
  } else {
    const win = BrowserWindow.getAllWindows().find((w) => w.isVisible() && !w.isMinimized());
    if (!win) return null;
    capture = ['-w', String(win.getNativeWindowHandle().readUInt32LE(0))];
  }
  const args = [...capture, '-f', String(o.fps || 60), '-k', 'h264', '-bm', 'cbr', '-q', String(Math.round(o.bitrateMbps * 1000)),
    '-ac', 'aac', '-a', 'default_output', '-o', o.file];
  // -s is a size limit that keeps the aspect ratio, so only the height needs to bind.
  if (o.height > 0) args.push('-s', `7680x${o.height}`);
  return { cmd: 'gpu-screen-recorder', args };
}

// Run one recorder and wait until it is really recording. wf-recorder and ffmpeg fail at once if they
// are going to. gpu-screen-recorder may sit in the screen share picker, so wait for its output file.
async function launch(rec: Recorder, file: string): Promise<boolean> {
  const viaFile = rec.cmd === 'gpu-screen-recorder';
  const p = spawn(rec.cmd, rec.args, { stdio: ['ignore', 'ignore', 'pipe'] });
  pending = p;
  let err = '';
  p.stderr?.on('data', (d) => (err = (err + String(d)).slice(-4000)));
  const ok = await new Promise<boolean>((resolve) => {
    let poll: NodeJS.Timeout | null = null;
    let limit: NodeJS.Timeout | null = null;
    const done = (v: boolean) => {
      if (poll) clearInterval(poll);
      if (limit) clearTimeout(limit);
      resolve(v);
    };
    p.once('exit', () => done(false));
    p.once('error', () => done(false)); // not installed
    if (viaFile) {
      poll = setInterval(() => fs.existsSync(file) && done(true), 200);
      // It ignores SIGINT while the picker is open.
      limit = setTimeout(() => {
        p.kill('SIGKILL');
        done(false);
      }, 90000);
    } else {
      limit = setTimeout(() => done(true), 1200);
    }
  });
  pending = null;
  if (!ok) {
    logger.warn(`${rec.cmd} did not start recording: ${err.trim().slice(-300)}`);
    return false;
  }
  proc = p;
  outFile = file;
  startedAt = Date.now();
  p.once('exit', (code) => {
    logger.info(`GPU recording finished (exit ${code}): ${outFile}`);
    if (proc === p) proc = null;
  });
  logger.info(`GPU recording started: ${rec.cmd} ${rec.args.join(' ')}`);
  return true;
}

// Resolves to the file path once a recorder is running, or null (the caller falls back to the built-in recorder).
// JCP_RECORDER=gpu-screen-recorder skips the others, to try it on a desktop where they work.
export async function startGpuRecording(o: GpuOptions): Promise<string | null> {
  if (proc || pending) return null;
  if (process.env.JCP_RECORDER !== 'gpu-screen-recorder') {
    const first = await screenAreaRecorder(o);
    if (first && (await launch(first, o.file))) return o.file;
  }
  const second = gsrRecorder(o);
  if (second && (await launch(second, o.file))) return o.file;
  return null;
}

export const gpuRecordingOn = () => proc !== null;
export const gpuRecordingElapsed = () => (proc ? Date.now() - startedAt : 0);

// SIGINT lets the recorder finish the file properly. Resolves when it has exited.
export function stopGpuRecording(): Promise<void> {
  pending?.kill('SIGKILL');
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
