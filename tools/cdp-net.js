// Usage: NODE_PATH=... node cdp-net.js <url-substring> <seconds> [navigate-url]
// Logs XHR/fetch requests (method, status, size, url) of a page target for N seconds, optionally
// after navigating it. Request URLs only, no headers or bodies (those can hold tokens).
const http = require('http');
const WebSocket = require('ws');
const [, , match, secs, nav] = process.argv;

http.get('http://127.0.0.1:9223/json/list', (res) => {
  let body = '';
  res.on('data', (c) => (body += c));
  res.on('end', () => {
    const t = JSON.parse(body).find((x) => x.type === 'page' && x.url.includes(match));
    if (!t) { console.log('no target'); process.exit(1); }
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    const reqs = {};
    let id = 0;
    const send = (method, params = {}) => ws.send(JSON.stringify({ id: ++id, method, params }));
    ws.on('open', () => {
      send('Network.enable');
      if (nav) send('Page.navigate', { url: nav });
      setTimeout(() => process.exit(0), Number(secs) * 1000);
    });
    ws.on('message', (m) => {
      const msg = JSON.parse(m);
      if (msg.method === 'Network.requestWillBeSent') {
        const r = msg.params;
        if (['XHR', 'Fetch'].includes(r.type)) reqs[r.requestId] = { method: r.request.method, url: r.request.url };
      } else if (msg.method === 'Network.responseReceived') {
        const r = msg.params;
        if (reqs[r.requestId]) reqs[r.requestId].status = r.response.status;
      } else if (msg.method === 'Network.loadingFinished') {
        const r = reqs[msg.params.requestId];
        if (r) console.log(`${r.method} ${r.status} ${msg.params.encodedDataLength}B ${r.url.slice(0, 200)}`);
      }
    });
  });
});
