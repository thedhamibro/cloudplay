// Prints header NAMES (never values) of the first request to a URL substring after reloading the page.
const http = require('http'); const WebSocket = require('ws');
const [, , match, urlPart] = process.argv;
http.get('http://127.0.0.1:9223/json/list', (res) => { let b=''; res.on('data',c=>b+=c); res.on('end',()=>{
  const t = JSON.parse(b).find(x=>x.type==='page'&&x.url.includes(match));
  const ws = new WebSocket(t.webSocketDebuggerUrl); let id=0; const send=(m,p={})=>ws.send(JSON.stringify({id:++id,method:m,params:p}));
  ws.on('open',()=>{send('Network.enable');send('Page.reload');setTimeout(()=>process.exit(0),15000);});
  ws.on('message',m=>{const msg=JSON.parse(m);
    if(msg.method==='Network.requestWillBeSentExtraInfo'){const h=msg.params.headers; const u=h[':path']||''; if(u.includes(urlPart)){console.log(Object.keys(h).join(', ')); process.exit(0);}}
    if(msg.method==='Network.requestWillBeSent' && msg.params.request.url.includes(urlPart)){console.log('REQ', Object.keys(msg.params.request.headers).join(', '));}
  });});});
