const PORT = 9395;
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
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, s); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,200); return r.result?.result?.value; };
// README 的祖先里有没有命中 [class*=clipboard]
console.log('README_CLOSEST_CLIPBOARD', await ev('(function(){var a=document.querySelector("article.markdown-body");var m=a.closest(\'[class*="clipboard"]\');return m?m.tagName+"."+String(m.className):"none";})()'));
console.log('P_CLOSEST_CLIPBOARD', await ev('(function(){var p=document.querySelector("article.markdown-body p");var m=p.closest(\'[class*="clipboard"]\');return m?m.tagName+"."+String(m.className):"none";})()'));
// 直接判断当前代码里 isNonContentText 会怎么判（按 1.10.3 的规则）
console.log('WOULD_SKIP', await ev('(function(){var p=document.querySelector("article.markdown-body p");var SEL=\'[role="tooltip"], [aria-hidden="true"], [hidden], [class*="sr-only"], [class*="visually-hidden"], [class*="visuallyhidden"], [class*="screen-reader"], [class*="element-invisible"], [class*="cdk-visually-hidden"], [class*="tooltip"], [class*="clipboard"]\';var hit=p.closest(SEL);return hit?("SKIP by "+hit.tagName+"."+String(hit.className)):"would-translate";})()'));
