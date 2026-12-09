import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const REPO_ROOT = 'D:/Projects/ChromeAI-translator';
const PORT = 9385, CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROXY = 'http://10.88.88.8:10809', TARGET = 'https://github.com/andrewyng/openworker';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wt = (p, ms, tag) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout:' + tag)), ms))]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pick4-'));
spawn(CHROME, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, `--proxy-server=${PROXY}`,
  '--no-first-run', '--no-default-browser-check', '--window-size=1440,900', '--window-position=40,40', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 80 && !wsUrl; i++) { await sleep(250); try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) wsUrl = (await r.json()).webSocketDebuggerUrl; } catch {} }
const ws = new WebSocket(wsUrl);
await wt(new Promise((r) => ws.addEventListener('open', r)), 5000, 'open');
let seq = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (m, p = {}, sid) => wt(new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method: m, params: p, ...(sid ? { sessionId: sid } : {}) })); }), 15000, m);
const ext = (await send('Extensions.loadUnpacked', { path: REPO_ROOT })).result;
const t = await send('Target.createTarget', { url: TARGET });
const s = (await send('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId;
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, s).catch(() => {});
await sleep(9000);
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, s); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,300); return r.result?.result?.value; };
console.log('TITLE', await ev('document.title'));
console.log('README_RECT', await ev('(function(){var a=document.querySelector("article.markdown-body")||document.querySelector(".markdown-body");if(!a)return "none";var r=a.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),cls:String(a.className).slice(0,60)});})()'));

const sws = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'service_worker' && String(x.url).includes('chrome-extension://'));
const sw = (await send('Target.attachToTarget', { targetId: sws.targetId, flatten: true })).result.sessionId;
const enter = "chrome.tabs.query({}, function(tabs){ var tb = tabs.find(function(x){ return String(x.url||'').indexOf('openworker') >= 0; }); if (!tb) { return; } chrome.tabs.sendMessage(tb.id, { action: 'trigger-page-translate' }, function(r){ if (chrome.runtime.lastError) { window.__err = chrome.runtime.lastError.message; } window.__resp = JSON.stringify(r); }); }); 'sent'";
console.log('ENTER', await send('Runtime.evaluate', { expression: enter, returnByValue: true }, sw).then((r) => r.result?.result?.value));
await sleep(1500);
console.log('OVERLAY', await ev('(function(){var o=document.querySelector(".ai-picker-overlay");return o?JSON.stringify({d:o.style.display}):"none";})()'));
console.log('TOAST', JSON.stringify(String(await ev('(function(){var t=document.getElementById("ai-translate-toast");return t?t.innerText:"";})()')).slice(0, 80)));

const R = JSON.parse(await ev('(function(){var a=document.querySelector("article.markdown-body")||document.querySelector(".markdown-body");var r=a.getBoundingClientRect();return JSON.stringify({x:r.x,y:r.y,w:r.width,h:r.height});})()'));
const pts = [
  ['README 第一段', Math.round(R.x + 60), Math.round(R.y + 260)],
  ['README 大标题 OpenWorker', Math.round(R.x + R.w / 2), Math.round(R.y + 30)],
  ['文件列表行', Math.round(R.x + 120), Math.round(Math.max(40, R.y - 520))],
];
for (const [label, x, y] of pts) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, s);
  await sleep(350);
  const st = await ev('(function(){var o=document.querySelector(".ai-picker-overlay");if(!o)return "no-overlay";var hit=document.elementFromPoint(' + x + ',' + y + ');return JSON.stringify({d:o.style.display,w:o.style.width,h:o.style.height,hit:hit?hit.tagName+"."+String(hit.className||"").slice(0,30):null});})()');
  console.log('HOVER', label, x + ',' + y, st);
}
console.log('PROFILE', profile);
