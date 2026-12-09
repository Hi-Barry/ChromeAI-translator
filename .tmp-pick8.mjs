import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const PORT = 9393, CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROXY = 'http://10.88.88.8:10809', TARGET = 'https://github.com/andrewyng/openworker';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wt = (p, ms, tag) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout:' + tag)), ms))]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pick8-'));
spawn(CHROME, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, `--proxy-server=${PROXY}`, '--no-first-run', '--no-default-browser-check', '--window-size=1440,1000', '--window-position=40,20', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 80 && !wsUrl; i++) { await sleep(250); try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) wsUrl = (await r.json()).webSocketDebuggerUrl; } catch {} }
const ws = new WebSocket(wsUrl); await wt(new Promise((r) => ws.addEventListener('open', r)), 5000, 'open');
let seq = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (m, p = {}, sid) => wt(new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method: m, params: p, ...(sid ? { sessionId: sid } : {}) })); }), 15000, m);
const t = await send('Target.createTarget', { url: TARGET });
const s = (await send('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId;
await sleep(9000);
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, s); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,300); return r.result?.result?.value; };
console.log('VIEWPORT', await ev('window.innerWidth + "x" + window.innerHeight'));
// 把 README 顶部滚到视口内
await ev('(function(){var a=document.querySelector("article.markdown-body");var y=a.getBoundingClientRect().top+window.scrollY-120;window.scrollTo(0,y);})()');
await sleep(800);
const expr = [
  '(function(){',
  ' var a=document.querySelector("article.markdown-body"); var r=a.getBoundingClientRect();',
  ' var pts=[]; for (var dy=30; dy<600; dy+=110) { for (var dx=60; dx<700; dx+=260) pts.push([Math.round(r.x+dx), Math.round(r.y+dy), dx+","+dy]); }',
  ' var out = pts.map(function(p){',
  '  var el = document.elementFromPoint(p[0],p[1]);',
  '  if(!el) return {at:p[2], hit:"null"};',
  '  var chain=[], n=el; for(var i=0;i<4&&n&&n!==document.body;i++){ var cs=getComputedStyle(n); chain.push(n.tagName+"."+String(n.className||"").slice(0,18)+"[pe="+cs.pointerEvents+",pos="+cs.position+",cv="+(cs.contentVisibility||"")+"]"); n=n.parentElement; }',
  '  return { at:p[2], hit: el.tagName+"."+String(el.className||"").slice(0,24), chain: chain };',
  ' });',
  ' return JSON.stringify({rect:{x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}, pts: out}, null, 1);',
  '})()'
].join('\n');
const res = await ev(expr);
console.log('GRID', typeof res === 'string' ? res.slice(0, 4000) : res);
console.log('PROFILE', profile);
