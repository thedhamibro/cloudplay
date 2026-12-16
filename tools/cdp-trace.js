// Usage: CDP_PORT=9224 NODE_PATH=... node cdp-trace.js <seconds>
// Timeline of network requests across the page and its iframes while a game starts: method, type,
// host + path, query/body KEY NAMES only (values can hold tokens), status. No headers.
const http = require('http');
const WebSocket = require('ws');
const secs = Number(process.argv[2] || 60);
const port = process.env.CDP_PORT || 9224;
function start() {
  const rq = http.get(`http://127.0.0.1:${port}/json/version`, (res) => {
  let body = '';
  res.on('data', (c) => (body += c));
  res.on('end', () => {
    const ws = new WebSocket(JSON.parse(body).webSocketDebuggerUrl);
    const t0 = Date.now();
    let id = 0;
    const send = (method, params = {}, sessionId) => ws.send(JSON.stringify({ id: ++id, method, params, ...(sessionId ? { sessionId } : {}) }));
    const reqs = {};
    const ts = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5);
    const keys = (s) => { try { return Object.keys(JSON.parse(s)).join(','); } catch { return s ? '(non-json ' + s.length + 'B)' : ''; } };
    ws.on('open', () => {
      send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      send('Target.setDiscoverTargets', { discover: true });
      send('Target.getTargets');
      setTimeout(() => process.exit(0), secs * 1000);
    });
    ws.on('message', (m) => {
      const msg = JSON.parse(m);
      if (msg.method === 'Target.attachedToTarget') {
        const sid = msg.params.sessionId;
        send('Network.enable', {}, sid);
        send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid);
        send('Page.enable', {}, sid);
      } else if (msg.id && msg.result && msg.result.targetInfos) {
        for (const t of msg.result.targetInfos) send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
      } else if (msg.method === 'Page.frameNavigated') {
        const f = msg.params.frame; console.log(`${ts()} NAV ${f.parentId ? 'iframe' : 'top'} ${f.url.replace(/\?.*/, '').slice(0, 140)}`);
      } else if (msg.method === 'Network.requestWillBeSent') {
        const r = msg.params, u = new URL(r.request.url);
        if (/\.(png|jpe?g|webp|svg|woff2?|css|ico|gif|mp4)$/.test(u.pathname)) return;
        reqs[r.requestId] = true;
        const q = [...u.searchParams.keys()].join(',');
        console.log(`${ts()} ${r.request.method} ${r.type} ${u.host}${u.pathname.slice(0, 110)}${q ? ' ?' + q : ''}${r.request.postData ? ' BODY{' + keys(r.request.postData) + '}' : ''}`);
      } else if (msg.method === 'Network.responseReceived' && reqs[msg.params.requestId] && ['XHR', 'Fetch', 'Document', 'WebSocket'].includes(msg.params.type)) {
        const u = new URL(msg.params.response.url);
        console.log(`${ts()}   -> ${msg.params.response.status} ${u.host}${u.pathname.slice(0, 80)}`);
      } else if (msg.method === 'Network.webSocketCreated') {
        const u = new URL(msg.params.url); console.log(`${ts()} WS ${u.host}${u.pathname.slice(0, 80)}`);
      }
    });
  });
});
  rq.on('error', () => setTimeout(start, 100));
}
start();
