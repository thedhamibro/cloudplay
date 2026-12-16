// Usage: NODE_PATH=... node cdp-call.js <url-substring> <Domain.method> ['{"json":"params"}']
// Calls a raw CDP method on the first page target whose URL contains the substring (inspection only).
const http = require('http');
const WebSocket = require('ws');

const [, , match, method, params] = process.argv;

http.get('http://127.0.0.1:' + (process.env.CDP_PORT || 9223) + '/json/list', (res) => {
  let body = '';
  res.on('data', (c) => (body += c));
  res.on('end', () => {
    const targets = JSON.parse(body).filter((t) => t.type === 'page' && t.url.includes(match));
    if (!targets.length) {
      console.log('no target matching', match);
      process.exit(1);
    }
    const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
    ws.on('open', () => ws.send(JSON.stringify({ id: 1, method, params: params ? JSON.parse(params) : {} })));
    ws.on('message', (m) => {
      const msg = JSON.parse(m);
      if (msg.id === 1) {
        const res = msg.result || msg.error;
        if (process.env.SHOT && res && res.data) {
          require('fs').writeFileSync(process.env.SHOT, Buffer.from(res.data, 'base64'));
          console.log('saved ' + process.env.SHOT);
        } else {
          console.log(JSON.stringify(res, null, 1));
        }
        ws.close();
        setTimeout(() => process.exit(0), 50);
      }
    });
    ws.on('error', (e) => {
      console.log('ws error', e.message);
      process.exit(1);
    });
  });
});
