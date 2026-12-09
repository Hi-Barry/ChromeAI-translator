#!/usr/bin/env node
/**
 * 浏览器冒烟测试 — 零依赖（只用 Node 内置 fetch / WebSocket / http / child_process）
 *
 * 覆盖：真实 Chrome 装载扩展 → 内容脚本注入 → 选区翻译（本地 mock API）→ 弹窗出译文。
 *
 * 用法：
 *   node scripts/e2e/smoke.mjs              # 默认 headless
 *   node scripts/e2e/smoke.mjs --headed     # 可见窗口（排查问题用）
 *   CHROME_PATH="/path/to/chrome" node scripts/e2e/smoke.mjs
 *
 * 退出码：0 全部通过；1 有断言失败；2 环境/启动失败。
 *
 * 注意：脚本不写仓库内文件；浏览器 profile 与 mock 服务都在临时目录/内存中，
 * 结束后关闭。不依赖任何 npm 包，也不需要真实 API Key。
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CDP_PORT = Number(process.env.E2E_CDP_PORT || 9333);
const FIXTURE_PORT = Number(process.env.E2E_FIXTURE_PORT || 8899);
const HEADED = process.argv.includes('--headed');
const SHARED_TEXT = 'The quick brown fox jumps over the lazy dog for the smoke test.';
const EXPECTED = '[译]' + SHARED_TEXT;

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ` :: ${detail}` : ''}`);
  return ok;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* 忽略不可访问路径 */
    }
  }
  return null;
}

// ---------- 测试页 + OpenAI 兼容 mock ----------

// 最小合法 PDF（带 xref 偏移）：单页 + Helvetica 文本，用来实测 vendored PDF.js 能否加载/渲染文本层
function makeMinimalPdf() {
  const content = 'BT /F1 24 Tf 40 120 Td (Hello PDF.js vendored) Tj ET';
  const objects = [
    // 关键：必须带一个 AcroForm 文本域。PDFScriptingManager.setDocument 在「无表单字段
    // 且无 JS 动作」时会提前 return，永远不会去建 QuickJS 沙箱——那样 sandbox 包装丢了
    // 具名导出也测不出来（表现为 PDF 表单脚本静默坏掉 + 控制台一条 setDocument 报错）。
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] /DA (/Helv 0 Tf 0 g) /DR << /Font << /Helv 7 0 R >> >> >> >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Resources << /Font << /F1 5 0 R /Helv 7 0 R >> >> /Contents 4 0 R /Annots [6 0 R] >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (smokeField) /Rect [40 40 240 70] /P 3 0 R /F 4 /DA (/Helv 12 Tf 0 g) >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.7\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((off) => {
    out += String(off).padStart(10, '0') + ' 00000 n \n';
  });
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function startFixture() {
  // 除正文段落外，再放一组「控件附属文本」：复制按钮的 hover 提示 / sr-only 标签 /
  // role=tooltip / aria-hidden。这些不该被整页翻译当成正文（真实案例：文档站的
  // 「Copy code to clipboard」被翻成一个大色块，炸掉代码块版式）。
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>E2E Fixture</title>
<style>
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; }
  .hover-tip { position: absolute; opacity: 0; }
  .hover-tip.shown { opacity: 1; }
  .code-wrap { position: relative; }
</style></head>
<body style="font:16px system-ui;max-width:720px;margin:40px auto">
<p id="target">${SHARED_TEXT}</p>
<div class="code-wrap">
  <pre><code>go build -o lattice ./cmd/server</code></pre>
  <div class="hover-tip shown" id="tip">Copy code to clipboard</div>
  <div class="sr-only" id="sr">Copy code to clipboard</div>
  <div role="tooltip" id="role-tip">Copy code to clipboard</div>
  <div aria-hidden="true" id="aria-hidden">Copy code to clipboard</div>
  <button type="button" id="copy-btn">Copy code</button>
</div>
<!-- GitHub 把整个 README 包在 .js-snippet-clipboard-copy-unpositioned 里：
     祖先命中 [class*=clipboard] 不得导致整块正文被跳过（回归守卫） -->
<div class="js-snippet-clipboard-copy-unpositioned" style="padding:8px">
  <p id="readme-para">Use the Desktop App to research, write, review code and carry out tasks.</p>
</div>
<p id="real-para">Point a client at the server and register the first account.</p>
<div style="position:absolute;left:8px;bottom:8px;width:420px" id="abs-panel">
  <p id="abs-wide">This paragraph sits in a wide absolutely positioned panel and must still be translated.</p>
</div>
</body></html>`;
  const pdfBytes = makeMinimalPdf();
  const server = createServer((req, res) => {
    if (req.url === '/test.pdf') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': pdfBytes.length,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
      });
      res.end(pdfBytes);
      return;
    }
    if (req.url.startsWith('/v1/')) {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          /* 忽略非 JSON 请求体 */
        }
        const userText = parsed?.messages?.find((m) => m.role === 'user')?.content ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '[译]' + userText } }] }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve) => server.listen(FIXTURE_PORT, '127.0.0.1', () => resolve(server)));
}

// ---------- 最小 CDP 客户端 ----------
function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let seq = 0;
  const client = { onEvent: null };
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
      return;
    }
    if (client.onEvent) client.onEvent(msg);
  });
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return { ws, ready, send, close: () => ws.close(), set onEvent(fn) { client.onEvent = fn; }, get onEvent() { return client.onEvent; } };
}

async function waitForCdp() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (res.ok) return (await res.json()).webSocketDebuggerUrl;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error(`CDP 在 15s 内未就绪（端口 ${CDP_PORT}）`);
}

async function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.error('未找到 Chrome，可设置 CHROME_PATH 环境变量指向可执行文件');
    process.exit(2);
  }

  // 端口占用时直接失败：绝不接管用户自己的 Chrome
  const taken = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then(() => true).catch(() => false);
  if (taken) {
    console.error(`CDP 端口 ${CDP_PORT} 已被占用（可能已有 Chrome 在调试模式运行），请设置 E2E_CDP_PORT 换一个端口`);
    process.exit(2);
  }

  const fixture = await startFixture();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-e2e-'));
  const args = [
    ...(HEADED ? [] : ['--headless=new']),
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ];
  const chromeProc = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  let cdp;
  try {
    const wsUrl = await waitForCdp();
    cdp = createCdpClient(wsUrl);
    await cdp.ready;

    // 1) 装载扩展
    const installed = await cdp.send('Extensions.loadUnpacked', { path: REPO_ROOT });
    const extId = installed.result?.id;
    check('扩展装载成功', !!extId, JSON.stringify(installed.error ?? installed.result));

    const list = await cdp.send('Extensions.getExtensions');
    const ext = (list.result?.extensions ?? []).find((e) => e.id === extId);
    check('扩展已启用且版本与 manifest 一致', !!ext && ext.enabled === true, JSON.stringify(ext));
    const manifestVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8')).version;
    check('装载版本与 manifest.json 一致', ext?.version === manifestVersion, `${ext?.version} vs ${manifestVersion}`);

    // 2) 打开设置页并写入 mock 配置
    const optTarget = await cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/options.html` });
    const optSession = (await cdp.send('Target.attachToTarget', { targetId: optTarget.result.targetId, flatten: true })).result.sessionId;
    await sleep(800);
    const cfg = await cdp.send('Runtime.evaluate', {
      expression: `chrome.storage.sync.set(${JSON.stringify({
        translationMode: 'remote',
        apiKey: 'sk-smoke',
        apiBaseUrl: `http://127.0.0.1:${FIXTURE_PORT}/v1`,
        model: 'deepseek-flash',
        targetLanguage: 'zh-CN',
      })}).then(() => 'ok')`,
      awaitPromise: true,
      returnByValue: true,
    }, optSession);
    check('设置页可写入配置', cfg.result?.result?.value === 'ok', JSON.stringify(cfg.result));

    // 2.1) 模型下拉必须由 config.js 清单渲染（唯一数据源），不允许残留死模型
    await sleep(300);
    const listProbe = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const sel = document.getElementById('model');
        const img = document.getElementById('imageModel');
        const values = [...sel.options].map((o) => o.value);
        return JSON.stringify({
          textCount: values.length,
          imageCount: img.options.length,
          groups: [...sel.querySelectorAll('optgroup')].map((g) => g.label),
          selected: sel.value,
          imageSelected: img.value,
          chips: document.querySelectorAll('#textPresetChips .preset-btn').length,
          dead: ['gpt-4o-mini', 'gpt-4o', 'deepseek-chat', 'deepseek-reasoner', 'kimi-k2.6',
            'Qwen/Qwen3-VL-235B-A22B-Instruct', 'moonshotai/Kimi-K2.6'].filter((v) => values.includes(v)),
        });
      })()`,
      returnByValue: true,
    }, optSession);
    const modelList = JSON.parse(listProbe.result?.result?.value || '{}');
    check('文本模型下拉已渲染（>=20 项）', modelList.textCount >= 20, JSON.stringify(modelList));
    check('图片模型下拉已渲染（>=8 项）', modelList.imageCount >= 8, JSON.stringify(modelList));
    check('地址胶囊已渲染（10 个供应商）', modelList.chips === 10, `chips=${modelList.chips}`);
    check('下拉无死模型（OpenAI / deepseek-chat / kimi-k2.6 / SiliconFlow 中转）',
      Array.isArray(modelList.dead) && modelList.dead.length === 0, JSON.stringify(modelList.dead));
    check('翻译专用组存在', Array.isArray(modelList.groups) && modelList.groups.includes('翻译专用（短文本 4K）'), JSON.stringify(modelList.groups));
    check('当前选中项为写入的 deepseek-flash',
      modelList.selected === 'deepseek-flash' && modelList.imageSelected === 'deepseek-flash', JSON.stringify(modelList));

    // 2.2) 选中清单内模型应自动回填它的 API 地址（防「模型/地址错配」404）
    const autofill = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const sel = document.getElementById('model');
        sel.value = 'kimi-k3.1-pro';
        sel.dispatchEvent(new Event('change'));
        const base = document.getElementById('apiBaseUrl').value;
        const img = document.getElementById('imageModel');
        img.value = 'qwen3-vl-plus';
        img.dispatchEvent(new Event('change'));
        return JSON.stringify({ base, imageBase: document.getElementById('imageApiBaseUrl').value });
      })()`,
      returnByValue: true,
    }, optSession);
    const filled = JSON.parse(autofill.result?.result?.value || '{}');
    check('选中 Kimi 模型自动回填 Moonshot 地址', filled.base === 'https://api.moonshot.cn/v1', JSON.stringify(filled));
    check('选中 Qwen 图片模型自动回填 DashScope 地址',
      filled.imageBase === 'https://dashscope.aliyuncs.com/compatible-mode/v1', JSON.stringify(filled));

    // 3) 打开测试页，确认内容脚本注入
    const pageTarget = await cdp.send('Target.createTarget', { url: `http://127.0.0.1:${FIXTURE_PORT}/` });
    const pageSession = (await cdp.send('Target.attachToTarget', { targetId: pageTarget.result.targetId, flatten: true })).result.sessionId;
    await sleep(1200);
    // 内容脚本跑在隔离世界：必须先订阅执行上下文，拿到 origin 指向本扩展的那个 context
    const contexts = [];
    cdp.onEvent = (msg) => {
      if (msg.method === 'Runtime.executionContextCreated') contexts.push(msg.params.context);
    };
    await cdp.send('Runtime.enable', {}, pageSession);
    await sleep(500);
    const worldCtx = contexts
      .filter((c) => String(c.origin ?? '').includes(extId))
      .pop();
    check('找到内容脚本隔离世界', !!worldCtx, `contexts=${contexts.length}`);
    const evalInWorld = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        ...(worldCtx ? { contextId: worldCtx.id } : {}),
      }, pageSession);
      if (res.result?.exceptionDetails) return `EXCEPTION: ${res.result.exceptionDetails.exception?.description?.slice(0, 200)}`;
      return res.result?.result?.value;
    };
    await evalInWorld(`(function(){
      window.__e2eConsole = [];
      ['error', 'warn'].forEach(function(level){
        var orig = console[level];
        console[level] = function(){
          try { window.__e2eConsole.push(level + ': ' + Array.prototype.join.call(arguments, ' ')); } catch (e) {}
          return orig.apply(console, arguments);
        };
      });
      return 'ok';
    })()`);
    const injected = await evalInWorld('typeof CacheContext === "object" && typeof createTranslatorPopup === "function"');
    check('内容脚本已注入（隔离世界）', injected === true, String(injected));
    void contexts;

    // 4) 选区翻译 → 断言弹窗出现 mock 译文
    const translated = await evalInWorld(`(async function(){
      var el = document.getElementById('target');
      var range = document.createRange();
      range.selectNodeContents(el);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      var text = sel.toString().trim();
      createTranslatorPopup(text);
      var res = await chrome.runtime.sendMessage({ action: 'translate', text: text });
      if (!res || res.success === false) return 'ERROR: ' + (res && res.error);
      updateTranslationResult(res.translation);
      return res.translation;
    })()`);
    check('选区翻译返回 mock 译文', translated === EXPECTED, String(translated));
    const popupText = await evalInWorld(`(document.getElementById('ai-translator-popup') || {}).innerText || ''`);
    check('弹窗渲染出译文', String(popupText).includes(EXPECTED), String(popupText).slice(0, 120));

    // 4.1) 整页翻译：正文要翻，控件附属文本不能翻
    const swTargetsPage = await cdp.send('Target.getTargets');
    const swPage = (swTargetsPage.result?.targetInfos || []).find(
      (t) => t.type === 'service_worker' && String(t.url || '').includes(extId)
    );
    if (swPage) {
      const swPageSession = (await cdp.send('Target.attachToTarget', { targetId: swPage.targetId, flatten: true })).result.sessionId;
      await cdp.send('Runtime.evaluate', {
        expression: `chrome.tabs.query({}, function (tabs) {
          var t = tabs.find(function (x) { return String(x.url || '').indexOf('127.0.0.1:${FIXTURE_PORT}') >= 0; });
          if (!t) return;
          chrome.tabs.sendMessage(t.id, { action: 'trigger-page-translate-all' }, function () {});
        }); 'sent'`,
        returnByValue: true,
      }, swPageSession);
    }
    let pageAll = { blocks: 0, real: false };
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const raw = await evalInWorld(`(function(){
        var el = document.getElementById('real-para');
        var next = el && el.nextElementSibling;
        return JSON.stringify({
          blocks: document.querySelectorAll('.ai-translation').length,
          real: !!(next && next.classList.contains('ai-translation')),
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        pageAll = JSON.parse(raw);
        if (pageAll.real) break;
      }
    }
    check('整页翻译：正文段落产出译文', pageAll.real === true, JSON.stringify(pageAll));

    // 阈值不能误伤：宽幅绝对定位面板里的正文段落仍要翻译
    const absWide = await evalInWorld(`(function(){
      var el = document.getElementById('abs-wide');
      var next = el && el.nextElementSibling;
      return !!(next && next.classList.contains('ai-translation'));
    })()`);
    check('整页翻译：宽幅绝对定位面板内的正文仍翻译（阈值未误伤）', absWide === true, String(absWide));

    // 4.1.1) 祖先类名里含 clipboard/tooltip 不得让整块正文被跳过（GitHub README 回归）
    const readmePara = await evalInWorld(`(function(){
      var el = document.getElementById('readme-para');
      var next = el && el.nextElementSibling;
      return !!(next && next.classList.contains('ai-translation'));
    })()`);
    check('整页翻译：class 含 clipboard 的祖先不阻断正文（GitHub README 回归）',
      readmePara === true, String(readmePara));

    // 4.2) 控件附属文本不得被整页翻译（复制按钮的 tooltip / sr-only / aria-hidden）
    const controlProbe = await evalInWorld(`(function(){
      var ids = ['tip', 'sr', 'role-tip', 'aria-hidden', 'copy-btn'];
      var hit = ids.filter(function(id){
        var el = document.getElementById(id);
        if (!el) return true;
        if (el.hasAttribute('data-ai-translated')) return true;
        var next = el.nextElementSibling;
        return !!(next && next.classList.contains('ai-translation'));
      });
      return JSON.stringify({ hit: hit });
    })()`);
    check('控件附属文本未被翻译（tooltip / sr-only / aria-hidden / button）',
      controlProbe === '{"hit":[]}', String(controlProbe));

    // 5) PDF 查看器：vendored PDF.js 能加载文档、跑通 worker、渲染出文本层
    // 先开 about:blank 再导航：这样才能在文档加载前就开始收集控制台/网络错误
    const pdfTarget = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const pdfSession = (await cdp.send('Target.attachToTarget', { targetId: pdfTarget.result.targetId, flatten: true })).result.sessionId;

    // PDF 页的控制台错误收集（升级 PDF.js 最容易「静默坏掉」的地方：
    // 比如 sandbox 包装丢了 QuickJSSandbox 导出、语言包 404，都只在 console 里冒出来）
    const pdfConsole = [];
    cdp.onEvent = (msg) => {
      if (msg.sessionId !== pdfSession) return;
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        pdfConsole.push((msg.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' '));
      }
      if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        pdfConsole.push(msg.params.entry.text || msg.params.entry.url || '');
      }
    };
    await cdp.send('Runtime.enable', {}, pdfSession);
    await cdp.send('Log.enable', {}, pdfSession);
    await cdp.send('Page.navigate', {
      url: `chrome-extension://${extId}/pdf-viewer.html?file=http://127.0.0.1:${FIXTURE_PORT}/test.pdf`,
    }, pdfSession);
    const pdfEval = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, pdfSession);
      if (res.result?.exceptionDetails) {
        return `EXCEPTION: ${res.result.exceptionDetails.exception?.description?.slice(0, 200)}`;
      }
      return res.result?.result?.value;
    };
    // 等文档加载 + 首页渲染 + 文本层建立
    let pdfState = null;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const raw = await pdfEval(`(function(){
        var app = window.PDFViewerApplication;
        return JSON.stringify({
          hasApp: !!app,
          pages: app && app.pdfDocument ? app.pdfDocument.numPages : 0,
          spans: document.querySelectorAll('.textLayer span').length,
          text: (document.querySelector('.textLayer') || {}).textContent || '',
          fileUrl: window.__pdfExtensionFileUrl || '',
          workerSrc: window.PDFViewerApplicationOptions && window.PDFViewerApplicationOptions.get('workerSrc'),
          rendererSrc: window.PDFViewerApplicationOptions && window.PDFViewerApplicationOptions.get('rendererSrc'),
          iccUrl: window.PDFViewerApplicationOptions && window.PDFViewerApplicationOptions.get('iccUrl'),
          scripts: typeof Toast === 'object' && typeof CacheContext === 'object',
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        pdfState = JSON.parse(raw);
        if (pdfState.pages > 0 && pdfState.spans > 0) break;
      }
    }
    check('PDF 文档已加载（1 页）', pdfState && pdfState.pages === 1, JSON.stringify(pdfState));
    check('PDF 文本层已渲染', !!pdfState && pdfState.spans > 0, JSON.stringify(pdfState && { spans: pdfState.spans }));
    check('PDF 文本内容正确', !!pdfState && String(pdfState.text).includes('Hello PDF.js'), String(pdfState && pdfState.text).slice(0, 80));
    check('PDF ?file= 参数被接管', !!pdfState && String(pdfState.fileUrl).includes('/test.pdf'), String(pdfState && pdfState.fileUrl));
    check('PDF worker/renderer/icc 路径为扩展绝对 URL',
      !!pdfState && /^chrome-extension:\/\/.*build\/pdf\.worker\.polyfill\.mjs$/.test(pdfState.workerSrc || '') &&
        /^chrome-extension:\/\/.*build\/pdf\.renderer\.mjs$/.test(pdfState.rendererSrc || '') &&
        /^chrome-extension:\/\/.*web\/iccs\/$/.test(pdfState.iccUrl || ''),
      JSON.stringify(pdfState && { w: pdfState.workerSrc, r: pdfState.rendererSrc, i: pdfState.iccUrl }));
    check('PDF 页面内的翻译脚本已就位', !!pdfState && pdfState.scripts === true, String(pdfState && pdfState.scripts));
    // l10n 是异步的（locale.json → zh-CN/viewer.ftl 两次 fetch），必须轮询等它落地：
    // 只采样一次会在慢机器/CI 上读到空 title（实测 Ubuntu runner 稳定复现）
    let pdfL10n = { prev: '', next: '' };
    for (let i = 0; i < 40; i++) {
      const raw = await pdfEval(`(function(){
        return JSON.stringify({
          prev: (document.getElementById('previous') || {}).title || '',
          next: (document.getElementById('next') || {}).title || '',
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        pdfL10n = JSON.parse(raw);
        if (pdfL10n.prev) break;
      }
      await sleep(200);
    }
    check('PDF 查看器界面为中文（l10n 生效）',
      pdfL10n.prev === '上一页' && pdfL10n.next === '下一页', JSON.stringify(pdfL10n));

    // 6) PDF「翻译本页」：文本层段落模型 → mock API → 原位浮层（升级 PDF.js 后最容易静默弄坏的一条链路）
    const swTargets = await cdp.send('Target.getTargets');
    const sw = (swTargets.result?.targetInfos || []).find(
      (t) => t.type === 'service_worker' && String(t.url || '').includes(extId)
    );
    if (sw) {
      const swSession = (await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).result.sessionId;
      await cdp.send('Runtime.evaluate', {
        expression: `chrome.tabs.query({}, function (tabs) {
          var t = tabs.find(function (x) { return String(x.url || '').indexOf('pdf-viewer.html') >= 0; });
          if (!t) return;
          chrome.runtime.sendMessage({ action: 'trigger-page-translate-all', _targetTabId: t.id }, function () {});
        }); 'sent'`,
        returnByValue: true,
      }, swSession);
    }
    let pdfOverlays = 0;
    let pdfOverlayText = '';
    for (let i = 0; i < 50; i++) {
      await sleep(300);
      const raw = await pdfEval(`(function(){
        var nodes = document.querySelectorAll('.ai-pdf-translation');
        return JSON.stringify({ n: nodes.length, text: nodes[0] ? (nodes[0].innerText || '') : '' });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.n > 0) {
          pdfOverlays = parsed.n;
          pdfOverlayText = parsed.text;
          break;
        }
      }
    }
    // 控制台不得有 PDF.js 内部错误（sandbox 沙箱创建失败 / 资源 404 都只在这里可见）
    const pdfErrors = pdfConsole.filter((line) =>
      /setDocument:|QuickJSSandbox|ERR_FILE_NOT_FOUND|pdfjs-loading-error|failed to (load|fetch)/i.test(line)
    );
    check('PDF 页控制台无 PDF.js 内部错误', pdfErrors.length === 0, JSON.stringify(pdfErrors).slice(0, 400));

    check('PDF「翻译本页」产出原位浮层（文本层段落模型 + mock API）', pdfOverlays > 0, `overlays=${pdfOverlays}`);
    check('PDF 浮层内含 mock 译文', String(pdfOverlayText).includes('[译]'), String(pdfOverlayText).slice(0, 80));

  } finally {
    try {
      // 先走 CDP 优雅关闭：浏览器主进程会脱离启动器，kill()/按树杀都摸不到它
      await Promise.race([cdp?.send('Browser.close'), sleep(800)]);
    } catch {
      /* 已关闭 */
    }
    try {
      cdp?.close();
    } catch {
      /* 已关闭 */
    }
    try {
      if (process.platform === 'win32') {
        // 兜底：Windows 上 kill() 只结束启动器进程——按树强杀残余
        spawn('taskkill', ['/PID', String(chromeProc.pid), '/T', '/F'], { stdio: 'ignore' });
        await sleep(300);
      } else {
        chromeProc.kill();
      }
    } catch {
      /* 已退出 */
    }
    fixture.close();
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* Windows 可能仍占用部分文件 */
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - failed.length} passed, ${failed.length} failed ===`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('冒烟测试异常：', err?.stack ?? err);
  process.exit(2);
});
