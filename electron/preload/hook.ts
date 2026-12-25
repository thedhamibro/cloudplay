import { webFrame } from 'electron';
import { settings } from './config';

// Hooks RTCPeerConnection in the page's own JavaScript world (the preload runs in an isolated one) so
// we can read WebRTC stats and apply the low latency setting.
export const injectHook = () => {
  const lowLatency = !!settings.lowLatency;
  const scriptContent = `
    (function() {
      const LOW_LATENCY = ${lowLatency ? 'true' : 'false'};
      // Ask the receiver to hold as little video/audio as it can before playing. Lower delay, but
      // any network jitter then shows up as stutter instead of being smoothed over.
      function applyLowLatency(pc) {
        if (!LOW_LATENCY) return;
        pc.addEventListener('track', (ev) => {
          try { ev.receiver.jitterBufferTarget = 0; } catch (e) {}
          try { ev.receiver.playoutDelayHint = 0; } catch (e) {}
        });
      }
      const activeConnections = new Set();
      let pcSeq = 0;

      // Replace RTCPeerConnection on one window (this page, or a same-origin iframe: some vendors
      // build the player in an about:blank iframe with its own native constructor).
      function hookWindow(w) {
        try {
          if (!w || w.__jcpHooked) return;
          const Orig = w.RTCPeerConnection || w.webkitRTCPeerConnection;
          if (!Orig) return;
          const Hooked = function(config, constraints) {
            const pc = new Orig(config, constraints);
            pc.__jcpId = ++pcSeq;
            activeConnections.add(pc);
            applyLowLatency(pc);
            pc.addEventListener('connectionstatechange', () => {
              if (pc.connectionState === 'closed' || pc.connectionState === 'failed') {
                activeConnections.delete(pc);
              }
            });
            return pc;
          };
          Hooked.prototype = Orig.prototype;
          Object.keys(Orig).forEach((key) => { Hooked[key] = Orig[key]; });
          w.RTCPeerConnection = Hooked;
          if (w.webkitRTCPeerConnection) w.webkitRTCPeerConnection = Hooked;
          w.__jcpHooked = true;
        } catch (e) {
          /* cross-origin frame: cannot be hooked from here */
        }
      }
      hookWindow(window);

      const scanFrames = () => {
        document.querySelectorAll('iframe').forEach((f) => {
          try { hookWindow(f.contentWindow); } catch (e) {}
        });
      };
      // Observe the document itself (not documentElement): this script can run before <html> exists.
      // Wrapped so a failure here can never stop the stats polling below.
      try {
        new MutationObserver(scanFrames).observe(document, { childList: true, subtree: true });
      } catch (e) {
        console.warn('JioCloudPlay: frame observer failed', e);
      }
      setInterval(scanFrames, 150);
      try { scanFrames(); } catch (e) {}

      // Stats polling inside main world context
      setInterval(async () => {
        if (activeConnections.size === 0) return;
        
        for (const pc of activeConnections) {
          if (pc.connectionState === 'closed') {
            activeConnections.delete(pc);
            continue;
          }
          try {
            const stats = await pc.getStats();
            const statsList = [];
            stats.forEach((report) => {
              statsList.push(report);
            });
            // Send serialized array of statistics back to preload script context
            window.postMessage({ type: 'JCLOUDPLAY_WEBRTC_STATS', stats: statsList, pc: pc.__jcpId }, '*');
          } catch (e) {
            console.error('JioCloudPlay: Stats retrieval failed:', e);
          }
        }
      }, 1000);
    })();
  `;

  try {
    const script = document.createElement('script');
    script.textContent = scriptContent;
    document.documentElement.appendChild(script);
    script.remove();
    console.log('JioCloudPlay: Synchronously injected main world hook tag.');
  } catch (err) {
    console.warn('JioCloudPlay: Preload tag injection failed, falling back to executeJavaScript:', err);
    webFrame.executeJavaScript(scriptContent)
      .then(() => console.log('JioCloudPlay: Main world hook script executed via executeJavaScript.'))
      .catch((e) => console.error('JioCloudPlay: executeJavaScript hook failed:', e));
  }
};
