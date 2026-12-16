// Usage: NODE_PATH=~/jcloudplay/src/node_modules node cdp-eval.js <url-substring> '<js expression>'
// Evaluates a JS expression in the first page target whose URL contains the substring (read-only inspection).
const http = require('http');
const WebSocket = require('ws');

const [, , match, expr] = process.argv;

http.get('http://127.0.0.1:' + (process.env.CDP_PORT || 9223) + '/json/list', (res) => {
  let body = '';
  res.on('data', (c) => (body += c));
  res.on('end', () => {
    const targets = JSON.parse(body).filter((t) => (process.env.CDP_TYPE === 'any' ? true : t.type === 'page') && t.url.includes(match));
    if (!targets.length) {
      console.log('no target matching', match);
      process.exit(1);
    }
    const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
    ws.on('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    });
    ws.on('message', (m) => {
      const msg = JSON.parse(m);
      if (msg.id === 1) {
        console.log(JSON.stringify(msg.result && msg.result.result ? msg.result.result.value : msg, null, 1));
        ws.close();
        process.exit(0);
      }
    });
    ws.on('error', (e) => {
      console.log('ws error', e.message);
      process.exit(1);
    });
  });
});
