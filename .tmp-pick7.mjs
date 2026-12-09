import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const REPO_ROOT = 'D:/Projects/ChromeAI-translator';
const PORT = 9391, CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROXY = 'http://10.88.88.8:10809', TARGET = 'https://github.com/andrewyng/openworker';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wt = (p, ms, tag) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout:' + tag)), ms))]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pick7-'));
spawn(CHROME, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, `--proxy-server=${PROXY}`, '--no-first-run', '--no-default-browser-check', '--window-size=1440,1000', '--window-position=40,20', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 80 && !wsUrl; i++) { await sleep(250); try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) wsUrl = (await r.json()).webSocketDebuggerUrl; } catch {} }
const ws = new WebSocket(wsUrl); await wt(new Promise((r) => ws.addEventListener('open', r)), 5000, 'open');
let seq = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (m, p = {}, sid) => wt(new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method: m, params: p, ...(sid ? { sessionId: sid } : {}) })); }), 15000, m);
await send('Extensions.loadUnpacked', { path: REPO_ROOT });
const t = await send('Target.createTarget', { url: TARGET });
const s = (await send('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId;
await sleep(7000);
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, s); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,300); return r.result?.result?.value; };
const sws = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'service_worker' && String(x.url).includes('chrome-extension://'));
const sw = (await send('Target.attachToTarget', { targetId: sws.targetId, flatten: true })).result.sessionId;
const swEv = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sw); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,300); return r.result?.result?.value; };

console.log('FAB_COUNT_BEFORE', await ev('document.querySelectorAll(".ai-translate-fab").length'));
console.log('SET_STORAGE', await swEv("chrome.storage.sync.set({ showPageTranslateFab: true }).then(function(){ return 'done'; })"));
console.log('STORAGE_VALUE', await swEv("chrome.storage.sync.get('showPageTranslateFab').then(function(v){ return JSON.stringify(v); })"));
await send('Page.enable', {}, s);
await send('Page.reload', {}, s);
await sleep(8000);
console.log('FAB_AFTER_RELOAD', await ev('(function(){var f=document.querySelector(".ai-translate-fab");if(!f)return "none";var r=f.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)});})()'));
// 直接投递消息并读 lastError
const sendMsg = "new Promise(function(res){ chrome.tabs.query({}, function(tabs){ var tb=tabs.find(function(x){ return String(x.url||'').indexOf('openworker')>=0; }); if(!tb){ res('no-tab'); return; } chrome.tabs.sendMessage(tb.id, { action: 'trigger-page-translate' }, function(r){ res(JSON.stringify({ lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null, resp: r })); }); }); })";
console.log('SEND_MSG', await swEv(sendMsg));
await sleep(1500);
console.log('OVERLAY', await ev('(function(){var o=document.querySelector(".ai-picker-overlay");return o?JSON.stringify({d:o.style.display}):"none";})()'));
console.log('PROFILE', profile);
