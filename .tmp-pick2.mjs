const PORT = 9381;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wt = (p, ms, tag) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout:' + tag)), ms))]);
const v = await wt((await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(), 4000, 'ver');
const ws = new WebSocket(v.webSocketDebuggerUrl);
await wt(new Promise((r) => ws.addEventListener('open', r)), 5000, 'open');
let seq = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (m, p = {}, sid) => wt(new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method: m, params: p, ...(sid ? { sessionId: sid } : {}) })); }), 15000, m);
const t = (await send('Target.getTargets')).result.targetInfos.find((x) => String(x.url).includes('openworker') && x.type === 'page');
const s = (await send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result.sessionId;
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, s); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,300); return r.result?.result?.value; };

// 用 tabs.sendMessage 直接投递（普通页的正确路径），而不是带 _targetTabId 的广播
const sws = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'service_worker' && String(x.url).includes('chrome-extension://'));
const sw = (await send('Target.attachToTarget', { targetId: sws.targetId, flatten: true })).result.sessionId;
const msg = "chrome.tabs.query({}, function(tabs){ var tab = tabs.find(function(x){ return String(x.url||'').indexOf('openworker') >= 0; }); if (!tab) return 'no-tab'; chrome.tabs.sendMessage(tab.id, { action: 'trigger-page-translate' }, function(r){ window.__r = JSON.stringify(r); }); }); 'sent'";
console.log('MSG', await send('Runtime.evaluate', { expression: msg, returnByValue: true }, sw).then((r) => r.result?.result?.value));
await sleep(1500);
console.log('OVERLAY', await ev('(function(){var o=document.querySelector(".ai-picker-overlay");return o?JSON.stringify({display:o.style.display,cls:o.className}):"none";})()'));

const move = async (x, y, label) => {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, s);
  await sleep(300);
  const st = await ev('(function(){var o=document.querySelector(".ai-picker-overlay");if(!o)return "no-overlay";return JSON.stringify({display:o.style.display,l:o.style.left,t:o.style.top,w:o.style.width,h:o.style.height});})()');
  console.log('MOVE', label, st);
};
await move(1130, 470, 'README 正文段落');
await move(700, 318, 'README 大标题');
await move(500, 150, '文件列表行');
await move(1130, 240, 'README 容器上部');
