// Usage: node cdp-browser.js <Domain.method> [json params]  -- calls a CDP method on the browser target.
const http=require('http'),WebSocket=require('ws');
http.get('http://127.0.0.1:9223/json/version',r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>{
 const ws=new WebSocket(JSON.parse(b).webSocketDebuggerUrl);
 ws.on('open',()=>ws.send(JSON.stringify({id:1,method:process.argv[2],params:JSON.parse(process.argv[3]||'{}')})));
 ws.on('message',m=>{const x=JSON.parse(m); if(x.id===1){console.log(JSON.stringify(x.result||x.error)); process.exit(0);}});});});
