import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const REPO_ROOT = 'D:/Projects/ChromeAI-translator';
const PORT = 9395, CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROXY = 'http://10.88.88.8:10809', TARGET = 'https://github.com/andrewyng/openworker';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wt = (p, ms, tag) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout:' + tag)), ms))]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pick9-'));
spawn(CHROME, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, `--proxy-server=${PROXY}`, '--no-first-run', '--no-default-browser-check', '--window-size=1440,1000', '--window-position=40,20', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 80 && !wsUrl; i++) { await sleep(250); try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) wsUrl = (await r.json()).webSocketDebuggerUrl; } catch {} }
const ws = new WebSocket(wsUrl); await wt(new Promise((r) => ws.addEventListener('open', r)), 5000, 'open');
let seq = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (m, p = {}, sid) => wt(new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method: m, params: p, ...(sid ? { sessionId: sid } : {}) })); }), 15000, m);
const ext = (await send('Extensions.loadUnpacked', { path: REPO_ROOT })).result.id;
// 1) 用扩展自己的 options 页写配置（扩展页有 chrome.storage）
const opt = await send('Target.createTarget', { url: `chrome-extension://${ext}/options.html` });
const os_ = (await send('Target.attachToTarget', { targetId: opt.result.targetId, flatten: true })).result.sessionId;
await sleep(1500);
const r1 = await send('Runtime.evaluate', { expression: "chrome.storage.sync.set({ showPageTranslateFab: true, targetLanguage: 'zh-CN', translationMode: 'remote', apiKey: 'sk-test' }).then(function(){return 'set-ok';})", returnByValue: true, awaitPromise: true }, os_);
console.log('SET_CFG', r1.result?.result?.value, r1.result?.exceptionDetails ? JSON.stringify(r1.result.exceptionDetails).slice(0,200) : '');
// 2) 打开目标页
const t = await send('Target.createTarget', { url: TARGET });
const s = (await send('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId;
await sleep(9000);
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, s); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,200); return r.result?.result?.value; };
console.log('FAB', await ev('(function(){var f=document.querySelector(".ai-translate-fab");if(!f)return "none";var r=f.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)});})()'));
const fabJson = await ev('(function(){var f=document.querySelector(".ai-translate-fab");if(!f)return "none";var r=f.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)});})()');
if (fabJson !== 'none') {
  const f = JSON.parse(fabJson);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: f.x, y: f.y }, s);
  await sleep(800);
  const items = await ev('JSON.stringify([].slice.call(document.querySelectorAll(".ai-fab-menu-item")).map(function(e){var r=e.getBoundingClientRect();return {t:(e.innerText||"").trim().slice(0,12),x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};}))');
  console.log('MENU', items);
  const arr = JSON.parse(items || '[]');
  const pick = arr.find((i) => i.t.indexOf('选区') >= 0);
  if (pick) {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pick.x, y: pick.y, button: 'left', buttons: 1, clickCount: 1 }, s);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pick.x, y: pick.y, button: 'left', buttons: 0, clickCount: 1 }, s);
    await sleep(1200);
  }
}
console.log('OVERLAY', await ev('(function(){var o=document.querySelector(".ai-picker-overlay");return o?JSON.stringify({d:o.style.display}):"none";})()'));
// 3) 滚到 README 并逐点悬停，记录高亮框状态
await ev('(function(){var a=document.querySelector("article.markdown-body");window.scrollTo(0, a.getBoundingClientRect().top + window.scrollY - 120);})()');
await sleep(800);
const pts = JSON.parse(await ev('(function(){var a=document.querySelector("article.markdown-body");var r=a.getBoundingClientRect();return JSON.stringify([[r.x+80,r.y+40,"H1"],[r.x+120,r.y+150,"段落文字"],[r.x+300,r.y+150,"段落内链接"],[r.x+r.width/2,r.y+300,"徽章附近"],[r.x+80,r.y+430,"正文段落2"],[r.x+r.width-80,r.y+430,"段落右侧空白"],[r.x+80,r.y+560,"正文段落3"]]);})()'));
for (const [x, y, label] of pts) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x), y: Math.round(y) }, s);
  await sleep(400);
  const st = await ev('(function(){var o=document.querySelector(".ai-picker-overlay");var hit=document.elementFromPoint(' + Math.round(x) + ',' + Math.round(y) + ');return JSON.stringify({ov:o?o.style.display:"none",w:o?o.style.width:null,h:o?o.style.height:null,hit:hit?hit.tagName+"."+String(hit.className||"").slice(0,24):null});})()');
  console.log('HOVER', label, st);
}
console.log('PROFILE', profile);
