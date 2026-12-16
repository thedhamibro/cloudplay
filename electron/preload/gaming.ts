import { ipcRenderer } from 'electron';

// "Live" means a stream is playing in this page (WebRTC stats are arriving). While live the page
// hides an idle cursor and blocks a few shortcuts that would kill the session, and the main
// process keeps the screen awake.
let live = false;
export const isLive = () => live;
export function setLive(on: boolean): void {
  if (on === live) return;
  live = on;
  ipcRenderer.send('game:live', on);
}

// Stats arrive once a second while a stream is up; when they stop for a while the session is over.
let lastSeen = 0;
export function noteStats(): void {
  lastSeen = Date.now();
  setLive(true);
}
setInterval(() => {
  if (live && Date.now() - lastSeen > 8000) setLive(false);
}, 2000);
