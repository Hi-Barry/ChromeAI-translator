import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const REPO_ROOT = 'D:/Projects/ChromeAI-translator';
const PORT = 9381, CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROXY = 'http://10.88.88.8:10809';
const TARGET = 'https://github.com/andrewyng/openworker';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wt = (p, ms, tag) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout:' + tag)), ms))]);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pick-'));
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
console.log('EXT', ext?.id);
const t = await send('Target.createTarget', { url: TARGET });
const s = (await send('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId;
await sleep(9000);
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, s); if (r.result?.exceptionDetails) return 'EXC:' + String(r.result.exceptionDetails.exception?.description).slice(0,300); return r.result?.result?.value; };
console.log('TITLE', await ev('document.title'));

// 进入 picker 模式（background 广播 → content script 进入选区模式）
const sws = (await send('Target.getTargets')).result.targetInfos.find((x) => x.type === 'service_worker' && String(x.url).includes('chrome-extension://'));
if (sws) {
  const sw = (await send('Target.attachToTarget', { targetId: sws.targetId, flatten: true })).result.sessionId;
  await send('Runtime.evaluate', { expression: `chrome.tabs.query({}, function(tabs){
    var tab = tabs.find(function(x){ return String(x.url||'').indexOf('github.com/andrewyng/openworker') >= 0; });
    if (!tab) return;
    chrome.runtime.sendMessage({ action: 'trigger-page-translate', _targetTabId: tab.id }, function(){});
  }); 'sent'`, returnByValue: true }, sw);
  await sleep(1200);
}
console.log('PICKER_OVERLAY_EXISTS', await ev('!!document.querySelector(".ai-picker-overlay")'));

// 复刻 findPickable 的判定链，找 README 区域为什么被拒
const probe = `(function(){
  var INTERACTIVE = 'button, a[href], [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="menuitem"], [role="menu"], [role="toolbar"], [contenteditable="true"], select, input, textarea';
  var NONCONTENT = '[role="tooltip"], [aria-hidden="true"], [hidden], [class*="sr-only"], [class*="visually-hidden"], [class*="visuallyhidden"], [class*="screen-reader"], [class*="element-invisible"], [class*="cdk-visually-hidden"], [class*="tooltip"], [class*="clipboard"]';
  var TAGS = ['P','H1','H2','H3','H4','H5','H6','LI','TD','TH','BLOCKQUOTE','PRE','DIV','SUMMARY'];
  var ov = document.querySelector('.ai-picker-overlay');
  var prev = ov ? ov.style.display : null;
  if (ov) ov.style.display = 'none';
  function isVisible(el){ if (el.tagName==='BODY') return true; var st=getComputedStyle(el); if(st.display==='none'||st.visibility==='hidden'||st.opacity==='0')return false; if(el.offsetParent===null&&st.position!=='fixed')return false; return true; }
  function isCodeBlock(el){ if(el.tagName==='CODE'||el.tagName==='PRE')return true; var cs=el.querySelectorAll('code'); if(!cs.length)return false; var tot=el.textContent.trim().length; if(tot<2)return true; var cl=0; for(var i=0;i<cs.length;i++)cl+=cs[i].textContent.trim().length; return cl/tot>0.7; }
  function nonContent(el){
    if (el.closest(NONCONTENT)) return 'closest-noncontent:' + (el.closest(NONCONTENT).className||el.closest(NONCONTENT).tagName);
    var st=getComputedStyle(el);
    if (st.clip && /rect\(\s*0(px)?[,\s]+0(px)?[,\s]+0(px)?[,\s]+0(px)?\s*\)/.test(st.clip)) return 'clip';
    if (st.clipPath && /inset\(\s*50%/.test(st.clipPath)) return 'clip-path';
    if (parseFloat(st.fontSize)<1) return 'font-size0';
    var r=el.getBoundingClientRect();
    if (r.width<4&&r.height<4) return 'tiny';
    var pos=st.position;
    if ((pos==='absolute'||pos==='fixed')&&r.width<=320&&r.height<=60&&el.textContent.trim().length<=80) return 'floating-tip';
    return null;
  }
  var out = {};
  [[1130,470,'README 正文段落'],[700,318,'README 大标题'],[1100,496,'徽章附近'],[500,150,'文件列表行'],[1130,420,'README 容器空白']].forEach(function(pt){
    var x=pt[0],y=pt[1];
    var el=document.elementFromPoint(x,y);
    if(!el){ out[pt[2]]={hit:null}; return; }
    var chain=[]; var node=el; var picked=null; var reject='';
    while(node&&node!==document.body){
      var why=null;
      if(TAGS.indexOf(node.tagName)===-1) why='not-pickable-tag';
      else if(!isVisible(node)) why='invisible';
      else if(nonContent(node)) why='noncontent('+nonContent(node)+')';
      else if(node.hasAttribute('data-ai-translated')) why='already';
      else if(isCodeBlock(node)) why='code-block';
      else if(node.textContent.trim().length<2) why='too-short';
      if(why) reject=node.tagName+'.'+String(node.className||'').slice(0,24)+' → '+why;
      else { picked = node.tagName+'.'+String(node.className||'').slice(0,30); break; }
      node=node.parentElement;
    }
    out[pt[2]] = { hit: el.tagName+'.'+String(el.className||'').slice(0,40), picked: picked, firstReject: reject,
      insideInteractive: !!el.closest(INTERACTIVE) };
  });
  if (ov && prev !== null) ov.style.display = prev;
  return JSON.stringify(out, null, 1);
})()`;
console.log('PICK_PROBE', await ev(probe));
console.log('PROFILE', profile);
