import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const REPO_ROOT = 'D:/Projects/ChromeAI-translator';
const PORT = 9383, CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROXY = 'http://10.88.88.8:10809', TARGET = 'https://github.com/andrewyng/openworker';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wt = (p, ms, tag) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout:' + tag)), ms))]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pick3-'));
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
await sleep(9000);
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, s); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,300); return r.result?.result?.value; };
console.log('EXT', ext?.id, '| TITLE', await ev('document.title'));

// 进入选区模式：普通页必须用 tabs.sendMessage 直投（不能带 _targetTabId）
const sws = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'service_worker' && String(x.url).includes('chrome-extension://'));
const sw = (await send('Target.attachToTarget', { targetId: sws.targetId, flatten: true })).result.sessionId;
await send('Runtime.evaluate', { expression: "chrome.tabs.query({}, function(tabs){ var tb = tabs.find(function(x){ return String(x.url||'').indexOf('openworker') >= 0; }); if (tb) chrome.tabs.sendMessage(tb.id, { action: 'trigger-page-translate' }, function(){}); }); 'sent'", returnByValue: true }, sw);
await sleep(1500);
console.log('OVERLAY_AFTER_ENTER', await ev('(function(){var o=document.querySelector(".ai-picker-overlay");return o?JSON.stringify({display:o.style.display}):"none";})()'));

const move = async (x, y, label) => {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, s);
  await sleep(320);
  const st = await ev('(function(){var o=document.querySelector(".ai-picker-overlay");if(!o)return "no-overlay";return JSON.stringify({d:o.style.display,l:o.style.left,t:o.style.top,w:o.style.width,h:o.style.height});})()');
  console.log('MOVE', label, st);
};
await move(1130, 470, 'README正文段落');
await move(500, 150, '文件列表行');
await move(700, 318, 'README标题');
await move(1130, 250, 'README容器上部');

// 诊断：复刻 findPickable 的判定（不用正则，避开转义坑）
const probe = [
  '(function(){',
  ' var INTERACTIVE = \'button, a[href], [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="menuitem"], [role="menu"], [role="toolbar"], [contenteditable="true"], select, input, textarea\';',
  ' var NONCONTENT = \'[role="tooltip"], [aria-hidden="true"], [hidden], [class*="sr-only"], [class*="visually-hidden"], [class*="screen-reader"], [class*="tooltip"], [class*="clipboard"]\';',
  ' var TAGS = ["P","H1","H2","H3","H4","H5","H6","LI","TD","TH","BLOCKQUOTE","PRE","DIV","SUMMARY"];',
  ' var ov = document.querySelector(".ai-picker-overlay"); var prev = ov ? ov.style.display : null; if (ov) ov.style.display = "none";',
  ' function vis(el){ if(el.tagName==="BODY")return true; var st=getComputedStyle(el); if(st.display==="none"||st.visibility==="hidden"||st.opacity==="0")return false; if(el.offsetParent===null&&st.position!=="fixed")return false; return true; }',
  ' function code(el){ if(el.tagName==="CODE"||el.tagName==="PRE")return true; var cs=el.querySelectorAll("code"); if(!cs.length)return false; var tot=el.textContent.trim().length; if(tot<2)return true; var cl=0; for(var i=0;i<cs.length;i++)cl+=cs[i].textContent.trim().length; return cl/tot>0.7; }',
  ' function nc(el){ var hit=el.closest(NONCONTENT); if(hit) return "noncontent-closest:"+hit.tagName+"."+String(hit.className||"").slice(0,20); var st=getComputedStyle(el); if(st.clip&&st.clip.indexOf("rect(0")===0)return "clip"; if(st.clipPath&&st.clipPath.indexOf("inset(50%")===0)return "clip-path"; if(parseFloat(st.fontSize)<1)return "font0"; var r=el.getBoundingClientRect(); if(r.width<4&&r.height<4)return "tiny"; var pos=st.position; if((pos==="absolute"||pos==="fixed")&&r.width<=320&&r.height<=60&&el.textContent.trim().length<=80)return "floating-tip"; return null; }',
  ' var out={};',
  ' [[1130,470,"README正文段落"],[700,318,"README标题"],[500,150,"文件列表行"]].forEach(function(pt){',
  '  var el=document.elementFromPoint(pt[0],pt[1]); if(!el){out[pt[2]]={hit:null};return;}',
  '  var node=el,picked=null,rejects=[];',
  '  while(node&&node!==document.body){',
  '   var why=null;',
  '   if(TAGS.indexOf(node.tagName)===-1)why="not-pickable-tag";',
  '   else if(!vis(node))why="invisible(offsetParent="+(node.offsetParent===null)+",pos="+getComputedStyle(node).position+")";',
  '   else if(nc(node))why="noncontent["+nc(node)+"]";',
  '   else if(node.hasAttribute("data-ai-translated"))why="already-translated";',
  '   else if(code(node))why="code-block";',
  '   else if(node.textContent.trim().length<2)why="too-short";',
  '   if(why){rejects.push(node.tagName+"."+String(node.className||"").slice(0,26)+" => "+why);} else {picked=node.tagName+"."+String(node.className||"").slice(0,30);break;}',
  '   node=node.parentElement;',
  '  }',
  '  out[pt[2]]={hit:el.tagName+"."+String(el.className||"").slice(0,40),picked:picked,insideInteractive:!!el.closest(INTERACTIVE),rejects:rejects.slice(0,8)};',
  ' });',
  ' if(ov&&prev!==null)ov.style.display=prev;',
  ' return JSON.stringify(out,null,1);',
  '})()'
].join('\n');
console.log('PROBE', await ev(probe));
console.log('PROFILE', profile);
