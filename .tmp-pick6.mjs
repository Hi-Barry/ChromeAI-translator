import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const REPO_ROOT = 'D:/Projects/ChromeAI-translator';
const PORT = 9389, CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROXY = 'http://10.88.88.8:10809', TARGET = 'https://github.com/andrewyng/openworker';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wt = (p, ms, tag) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout:' + tag)), ms))]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pick6-'));
spawn(CHROME, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, `--proxy-server=${PROXY}`, '--no-first-run', '--no-default-browser-check', '--window-size=1440,900', '--window-position=40,40', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 80 && !wsUrl; i++) { await sleep(250); try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) wsUrl = (await r.json()).webSocketDebuggerUrl; } catch {} }
const ws = new WebSocket(wsUrl); await wt(new Promise((r) => ws.addEventListener('open', r)), 5000, 'open');
let seq = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (m, p = {}, sid) => wt(new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method: m, params: p, ...(sid ? { sessionId: sid } : {}) })); }), 15000, m);
const t = await send('Target.createTarget', { url: TARGET });
const s = (await send('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId;
await sleep(9000);
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, s); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,300); return r.result?.result?.value; };
// 滚到 README
await ev('(function(){var a=document.querySelector("article.markdown-body");window.scrollTo(0, a.getBoundingClientRect().top + window.scrollY - 150);})()');
await sleep(700);
console.log('README_RECT', await ev('(function(){var a=document.querySelector("article.markdown-body");var r=a.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)});})()'));
const expr = [
  '(function(){',
  ' var TAGS=["P","H1","H2","H3","H4","H5","H6","LI","TD","TH","BLOCKQUOTE","PRE","DIV","SUMMARY"];',
  ' var IA=\'button, a[href], [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="menuitem"], [role="menu"], [role="toolbar"], [contenteditable="true"], select, input, textarea\';',
  ' function vis(el){if(el.tagName==="BODY")return true;var st=getComputedStyle(el);if(st.display==="none"||st.visibility==="hidden"||st.opacity==="0")return false;if(el.offsetParent===null&&st.position!=="fixed")return false;return true;}',
  ' function code(el){if(el.tagName==="CODE"||el.tagName==="PRE")return true;var cs=el.querySelectorAll("code");if(!cs.length)return false;var tot=el.textContent.trim().length;if(tot<2)return true;var cl=0;for(var i=0;i<cs.length;i++)cl+=cs[i].textContent.trim().length;return cl/tot>0.7;}',
  ' function pick(x,y){ var el=document.elementFromPoint(x,y); if(!el)return null;',
  '  if(el.closest(".ai-translation"))return null; if(el.closest(IA))return {blocked:"interactive:"+el.closest(IA).tagName};',
  '  var node=el; while(node&&node!==document.body){ if(TAGS.indexOf(node.tagName)!==-1&&vis(node)&&!node.hasAttribute("data-ai-translated")&&!code(node)&&node.textContent.trim().length>=2)return node; node=node.parentElement;} return null; }',
  ' var a=document.querySelector("article.markdown-body"), r=a.getBoundingClientRect();',
  ' var pts=[[r.x+80,r.y+40,"大标题下方"], [r.x+r.width/2, r.y+30,"H1 标题"], [r.x+100,r.y+260,"正文段落1"], [r.x+40,r.y+700,"正文段落2"], [r.x+r.width/2,r.y+470,"徽章/badge"],[r.x+r.width-60,r.y+600,"右侧空白"],[r.x+r.width/2,r.y+1200,"下方正文"]];',
  ' var out=pts.map(function(p){ var b=pick(p[0],p[1]); var info=null; if(b&&b.nodeType===1){var br=b.getBoundingClientRect(); info={tag:b.tagName,cls:String(b.className||"").slice(0,32),w:Math.round(br.width),h:Math.round(br.height),top:Math.round(br.y)};} else if(b&&b.blocked){info={blocked:b.blocked};} return {at:p[2],hit:(document.elementFromPoint(p[0],p[1])||{}).tagName, pick:info}; });',
  ' return JSON.stringify(out,null,1);',
  '})()'
].join('\n');
console.log('PICK_MAP', await ev(expr));
console.log('PROFILE', profile);
