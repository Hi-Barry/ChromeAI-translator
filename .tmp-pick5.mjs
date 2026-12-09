import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const REPO_ROOT = 'D:/Projects/ChromeAI-translator';
const PORT = 9387, CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROXY = 'http://10.88.88.8:10809', TARGET = 'https://github.com/andrewyng/openworker';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wt = (p, ms, tag) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout:' + tag)), ms))]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pick5-'));
spawn(CHROME, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, `--proxy-server=${PROXY}`,
  '--no-first-run', '--no-default-browser-check', '--window-size=1440,900', '--window-position=40,40', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 80 && !wsUrl; i++) { await sleep(250); try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) wsUrl = (await r.json()).webSocketDebuggerUrl; } catch {} }
const ws = new WebSocket(wsUrl);
await wt(new Promise((r) => ws.addEventListener('open', r)), 5000, 'open');
let seq = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (m, p = {}, sid) => wt(new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method: m, params: p, ...(sid ? { sessionId: sid } : {}) })); }), 15000, m);
await send('Extensions.loadUnpacked', { path: REPO_ROOT });
const t = await send('Target.createTarget', { url: TARGET });
const s = (await send('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId;
await sleep(6000);
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, s); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,300); return r.result?.result?.value; };
const click = async (x, y) => { await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, s); await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, s); await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, s); await sleep(700); };

// 打开 FAB（默认关闭），然后真实点击 FAB → 菜单 → 「选区翻译」
const sws = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'service_worker' && String(x.url).includes('chrome-extension://'));
const sw = (await send('Target.attachToTarget', { targetId: sws.targetId, flatten: true })).result.sessionId;
await send('Runtime.evaluate', { expression: "chrome.storage.sync.set({ showPageTranslateFab: true, targetLanguage: 'zh-CN' }); 'ok'", returnByValue: true }, sw);
await send('Page.enable', {}, s);
await send('Page.reload', {}, s);
await sleep(7000);
console.log('FAB', await ev('(function(){var f=document.querySelector(".ai-translate-fab");if(!f)return "none";var r=f.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)});})()'));
const fab = await ev('(function(){var f=document.querySelector(".ai-translate-fab");if(!f)return "none";var r=f.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)});})()');
if (fab !== 'none') {
  const f = JSON.parse(fab);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: f.x, y: f.y }, s);
  await sleep(600);
  const items = await ev('(function(){var it=[].slice.call(document.querySelectorAll(".ai-fab-menu-item"));return JSON.stringify(it.map(function(e){var r=e.getBoundingClientRect();return {t:(e.innerText||"").trim(),x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};}));})()');
  console.log('MENU', items);
  const arr = JSON.parse(items);
  const pick = arr.find((i) => i.t.indexOf('选区') >= 0) || arr[0];
  if (pick) { await click(pick.x, pick.y); }
}
console.log('OVERLAY_AFTER_PICKER', await ev('(function(){var o=document.querySelector(".ai-picker-overlay");return o?JSON.stringify({d:o.style.display}):"none";})()'));
// 滚到 README 区域再悬停
const R = JSON.parse(await ev('(function(){var a=document.querySelector("article.markdown-body");var r=a.getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height,top:r.top+window.scrollY});})()'));
await ev('window.scrollTo(0,' + Math.round(R.top - 120) + ')');
await sleep(600);
const R2 = JSON.parse(await ev('(function(){var a=document.querySelector("article.markdown-body");var r=a.getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height});})()'));
const probes = [
  ['README 正文段落', Math.round(R2.x + 80), Math.round(R2.y + 260)],
  ['README H1 标题', Math.round(R2.x + R2.w / 2), Math.round(R2.y + 40)],
  ['README 容器空白', Math.round(R2.x + R2.w - 40), Math.round(R2.y + 600)],
];
for (const [label, x, y] of probes) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, s);
  await sleep(400);
  const st = await ev('(function(){var o=document.querySelector(".ai-picker-overlay");var hit=document.elementFromPoint(' + x + ',' + y + ');return JSON.stringify({ov:o?o.style.display:"no-overlay",w:o?o.style.width:null,h:o?o.style.height:null,hit:hit?hit.tagName+"."+String(hit.className||"").slice(0,26):null});})()');
  console.log('HOVER', label, x + ',' + y, st);
}
console.log('PROFILE', profile);
