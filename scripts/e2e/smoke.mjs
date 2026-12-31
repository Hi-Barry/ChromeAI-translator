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

// 流式用例：mock 只在「请求真的带 stream:true」且文本带标记时回 SSE，
// 其余请求继续回普通 JSON——顺带覆盖「网关无视流式参数」的降级路径。
const STREAM_TEXT = '[stream] The quick brown fox jumps over the lazy dog for the streaming smoke test.';
const STREAM_EXPECTED = '[译]' + STREAM_TEXT;
const BURST_TEXT = '[burst] Dense streaming chunks should be merged before hitting the DOM.';
const BURST_EXPECTED = '[译]' + BURST_TEXT;
// 推理原文：解析层必须丢弃，绝不能进结果区
const STREAM_REASONING = 'THINKING-DRAFT-MUST-NOT-RENDER';
// 分片间隔可由环境变量拉长，避免「首增量先于完成」的断言被调度抖动影响
const STREAM_CHUNK_DELAY_MS = Number(process.env.E2E_STREAM_DELAY_MS || 120);
const STREAM_TAIL_DELAY_MS = Number(process.env.E2E_STREAM_TAIL_MS || 500);

// 流式健壮性用例（issue #75）。夹具按文本标记选择行为，并记录请求/断连观测：
//   [stream] / [burst]  正常 SSE（已有用例）
//   [think]             先推 3 段推理（每段间隔 > 1s）再推正文 →「思考中 · Ns」计时
//   [abortmid]          吐 2 片正文后直接掐断连接（模拟超时/断网）→ 半截必须保留；
//                       同一文本的第二次请求恢复正常，用于验证「重试」按钮
//   [sseempty]          声明流式但解析为空 → 既有错误文案
const THINK_TEXT = '[think] Reasoning chunks must drive the thinking stopwatch, never render.';
const ABORT_TEXT = '[abortmid] Streaming text that gets cut in the middle of a shard.';
const EMPTY_SSE_TEXT = '[sseempty] A gateway that claims streaming but produces no content.';
const JSON_TEXT = 'A gateway that ignores the stream flag and returns plain JSON.';
const CLOSE_TEXT = '[stream] Closing the popup must abort the in-flight request.';
const SLOW_TEXT = '[slow] Sparse chunks keep the in-progress state beyond eight seconds.';

// 预取用例（ticket #77）：图标出现即预取（用户还没点），点击命中预取结果 →
// 立即出译文且**不再发请求**。长文本（>100 码点）不预取；标记 [prefail] 的
// 文本让 mock 一律返回 400，用来证明预取失败完全静默、点击时才走正常报错。
const PREFETCH_TEXT = '[prefetch] The quick brown fox jumps over the lazy dog six times.';
const PREFETCH_EXPECTED = '[译]' + PREFETCH_TEXT;
const PREFETCH_LONG_TEXT =
  '[prefetch-long] ' + 'The quick brown fox jumps over the lazy dog again and again.'.repeat(2);
const PREFETCH_FAIL_TEXT = '[prefail] A failing prefetch must stay completely silent for the user.';
const PREFETCH_CANCEL_TEXT = '[slow] A newer selection must abort this prefetch request.';
const PREFETCH_OFF_TEXT = '[prefetch-off] The switch must stop prefetch requests entirely.';
const PREFETCH_INFLIGHT_TEXT = '[delay] Clicking while the prefetch is still in flight shares it.';

// 选段模式预取用例（ticket #78）：进入选段模式即预取首屏内最多 3 个短块（不点也发），
// 点击命中不再发第二次请求；首屏之外与超过门槛的块不预取；Esc 退出真正中止在途请求。
const PICKER_SHORT_A = '[pk-a] The first short block on the first screen is prefetched before any click.';
const PICKER_SHORT_B = '[pk-b] The second short block on the first screen completes the picker budget.';
const PICKER_SHORT_C = '[pk-c] The third short block on the first screen is prefetched as well.';
const PICKER_LONG_TEXT =
  '[pk-long] ' + 'This block is far too long to be prefetched by the picker. '.repeat(2);
const PICKER_FAR_TEXT = '[pk-far] This block sits below the first screen and must never be prefetched.';
const PICKER_SLOW_A = '[slow] The first slow picker prefetch must be aborted when the mode is cancelled.';
const PICKER_SLOW_B = '[slow] The second slow picker prefetch must also be aborted on cancellation.';
const PICKER_SLOW_C = '[slow] The third slow picker prefetch must never start after cancellation.';

// 控件附属文本按子树过滤（issue #82 / ticket #83）：GitHub 代码块复制控件的 tooltip 文案。
// 普通包装 div 包着 button + tooltip 兄弟节点时，旧逻辑会把 tooltip 文案当正文翻译/预取。
const GITHUB_TOOLTIP_TEXT = 'Copy code to clipboard';
const CONTROL_MIXED_TEXT =
  'A normal paragraph inside the mixed container must still be translated even though ' +
  'a copy control tooltip lives beside it in the same box.';

// GitHub 风格 README 选区定位（issue #95 / #99）：外层卡片、README/License 页签栏、
// 带 clipboard 类名的正文包装 div、article.markdown-body（标题/段落/链接/纯链接段落/表格/行内代码单元格）。
const GH_README_TITLE = 'transitions-agent';
const GH_README_PARA = 'This README paragraph links to the';
const GH_README_LINK = 'documentation';
const GH_README_PARA_TAIL = 'for install steps.';
const GH_README_PARA_TEXT = `${GH_README_PARA} ${GH_README_LINK} ${GH_README_PARA_TAIL}`;
const GH_README_CELL_PLAIN = 'Plain table cell content.';
const GH_README_CELL_CODE = 'npx transitions-agent';
const GH_README_LINKS_A = 'One';
const GH_README_LINKS_B = 'Two';
const GH_README_LINKS_TEXT = `${GH_README_LINKS_A} · ${GH_README_LINKS_B}`;
const GH_README_CELL_MIXED_CODE = 'npm install';
const GH_README_CELL_MIXED_REQUEST = `Run [[c0]] to start.`;
const GH_README_CELL_MIXED_DISPLAY = `Run ${GH_README_CELL_MIXED_CODE} to start.`;
// 长 README 夹具：真实 GitHub README 往往有上百个原子块（段落/表格单元格），
// 额外加 32 个段落使整篇超过普通分组容器的 30 块上限，回归「按 ] 放大到整篇 article」。
const GH_README_EXTRA_COUNT = 32;
// 超过预取码点门槛（>100），避免选段预取顺带发请求干扰「tooltip 不出框」断言
const GH_CLASS_TOOLTIP_TEXT =
  'Copy code to clipboard from the header actions of this snippet block (long tooltip label kept beyond the prefetch threshold).';

// 主夹具的「小尺寸绝对定位普通卡片」（issue #99 废除几何一刀切）：必须被整页翻译
const ABS_SHORT_TEXT = 'Floating release note.';

// 通用非 GitHub 页面（issue #99：无 article / 无 markdown-body）：导航链接、正文内链接、
// 纯链接段落/列表、普通 header/footer、小尺寸 absolute 卡片/图注、混合/纯代码表格单元格。
const GP_NAV_LINK = 'Blog Home';
const GP_HEAD_TITLE = 'Blog Title';
const GP_HEAD_SUB = 'Subtitle text for header';
const GP_HEAD_LINK = 'Sign in';
const GP_PARA_TEXT = 'This paragraph has an inline documentation link inside it.';
const GP_LINKS_TEXT = 'Reference One · Reference Two';
const GP_REF_ONE = 'List Link One';
const GP_REF_TWO = 'List Link Two';
const GP_FLOAT_TEXT = 'Floating release note card.';
const GP_CAPTION_TEXT = 'Figure 1 floating caption.';
const GP_CELL_PLAIN = 'Plain cell content text.';
const GP_CELL_CODE = 'npx my-cli';
const GP_PURE_CODE = 'npx foo';
const GP_MIXED_CODE_REQUEST = 'Run [[c0]] to start the app.';
const GP_MIXED_CODE_DISPLAY = 'Run npm install to start the app.';
const GP_FOOT_LINK = 'Privacy Policy';

// 行间缝隙夹具（issue #99：≤8px 缝隙命中共容差；>8px 留白隐藏且点击退出）
const GAP_SMALL_A = 'First paragraph near a small gap.';
const GAP_SMALL_B = 'Second paragraph after a six pixel gap.';
const GAP_BIG_A = 'First paragraph before a large gap.';
const GAP_BIG_B = 'Second paragraph after a wide gap.';

// 折叠 details 夹具（issue #99）
const DETAILS_SUMMARY = 'Closed panel summary text';
const DETAILS_HIDDEN = 'Hidden paragraph inside closed details.';
const DETAILS_OPEN_SUMMARY = 'Open panel summary text';
const DETAILS_OPEN_PARA = 'Visible paragraph inside open details.';

// 全 div SPA + 主动升降级容器夹具（issue #99）
const SPA_A = 'First leaf paragraph text in the card.';
const SPA_B = 'Second leaf paragraph text in the card.';
const SPA_C = 'Third leaf paragraph text in the card.';
const SPA_OUTSIDE = 'Outside paragraph text below the card.';
const SPA_BUTTON_TEXT = 'Copy';

// 长页滚动对齐 + fixed 祖先卡片夹具（issue #99）
const LONG_A = 'First long page paragraph at the top of the viewport.';
const LONG_B = 'Second long page paragraph revealed after scrolling.';
const FIXED_PARA = 'Fixed card paragraph text.';

// 侧边栏流式（spec #72「侧边栏流式」）：侧边栏页当普通标签页打开，结果区按 50ms 合并逐片增长，
// 期间输入框与「翻译」按钮的屏幕坐标必须一点不动，完成后移除流式类恢复自然高度。
// 末尾不留空格：sidepanel.js 的 doTranslate → runTranslation 拿的是 textarea.value.trim()，
// 常量带尾随空格会让「发出的文本」与断言用的常量差一个字符（请求数断言会莫名变 0）。
const SIDEPANEL_TEXT = ('[stream] ' +
  ('The side panel result area keeps growing while the input box and the translate button stay ' +
    'exactly where they were. ').repeat(10)).trim();

// 区块骨架（spec #72「骨架出现但译文一次性插入」）：这个块 203 码点 > 预取门槛 100，
// 所以进入选段模式不会被预取，点击必然走「pending 骨架 → 真实请求 → 一次性插入」。
// [delay] 让 mock 把响应压 2 秒，骨架留出可观测窗口（不是靠调度抖动抢一帧）。
const SKELETON_TEXT = '[delay] ' +
  'This long block is never prefetched because it is far longer than one hundred code points, ' +
  'so clicking it always shows the pending skeleton before the translated text arrives in one single piece.';

// PDF 单段骨架（同一条规格）：用独立的一份单页 PDF，避免与「翻译本页」互踩缓存与浮层。
// 文本 105 码点 > 100（不预取），单行 10pt（高度 < 16px，也不进 PDF 预取候选），
// [delay] 给骨架同样留出 2 秒窗口。
const PDF_SKELETON_TEXT =
  '[delay] A PDF paragraph shows the pending skeleton while the slow translation request is still in flight.';

/** 夹具观测：请求日志（含 stream 标记）与「客户端提前断开」计数 */
const fixtureState = { requests: [], earlyCloses: 0 };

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

// 最小合法 PDF（带 xref 偏移）：单页 + Helvetica 文本，用来实测 vendored PDF.js 能否加载/渲染文本层。
// options.content / options.mediaBox 用于第二份「慢速单段」PDF（骨架用例）——默认值保持既有夹具原样。
function makeMinimalPdf(options) {
  const opts = options || {};
  const content = opts.content || 'BT /F1 24 Tf 40 120 Td (Hello PDF.js vendored) Tj ET';
  const mediaBox = opts.mediaBox || '0 0 400 200';
  // WinAnsiEncoding 用于项目符号（0x95）等非 ASCII 字形；ASCII 夹具保持默认编码不变。
  const fontEncoding = opts.winAnsi ? ' /Encoding /WinAnsiEncoding' : '';
  const objects = [
    // 关键：必须带一个 AcroForm 文本域。PDFScriptingManager.setDocument 在「无表单字段
    // 且无 JS 动作」时会提前 return，永远不会去建 QuickJS 沙箱——那样 sandbox 包装丢了
    // 具名导出也测不出来（表现为 PDF 表单脚本静默坏掉 + 控制台一条 setDocument 报错）。
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] /DA (/Helv 0 Tf 0 g) /DR << /Font << /Helv 7 0 R >> >> >> >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox}] /Resources << /Font << /F1 5 0 R /Helv 7 0 R >> >> /Contents 4 0 R /Annots [6 0 R] >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica${fontEncoding} >>`,
    '<< /Type /Annot /Subtype /Widget /FT /Tx /T (smokeField) /Rect [40 40 240 70] /P 3 0 R /F 4 /DA (/Helv 12 Tf 0 g) >>',
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica${fontEncoding} >>`,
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

// 项目符号列表夹具（ticket #93）：三条独立项目符号行 → groupPdfParagraphs 合并成一组。
// 0x95 在 WinAnsiEncoding 里是 bullet（•）；行距 20pt 小于 group 合并阈值且不影响段落拆分。
const BULLET_PDF_LINES = [
  'First bullet item with enough text to translate',
  'Second bullet item with enough text to translate',
  'Third bullet item with enough text to translate',
];
function makeBulletPdf() {
  const content = BULLET_PDF_LINES.map((text, i) =>
    `BT /F1 12 Tf 24 ${250 - i * 20} Td (\\225 ${text}) Tj ET`
  ).join('\n');
  return makeMinimalPdf({ content, mediaBox: '0 0 500 300', winAnsi: true });
}

// PDF 浮层缩放夹具（ticket #93）：第一段下方留大空白（贴下方），第二/三段紧邻（覆盖模式）。
// 每行都在页面右侧留出 >10% 空白 → collectPdfParagraphs 不会把相邻行并成同一段。
const OVERLAY_PDF_LINES = [
  'First paragraph for zoom relayout with enough text.',
  'Second paragraph close above the third paragraph.',
  'Third paragraph directly under second makes cover mode.',
];
function makeOverlayPdf() {
  const ys = [390, 300, 275];
  const content = OVERLAY_PDF_LINES.map((text, i) =>
    `BT /F1 14 Tf 24 ${ys[i]} Td (${text}) Tj ET`
  ).join('\n');
  return makeMinimalPdf({ content, mediaBox: '0 0 500 500' });
}

// 去水印夹具（ticket #93）：一页中包含
//  - 正常 12pt 正文（正文中位字号）
//  - 底部浅灰表格线（实心矩形，RGB 0.78 ≈ 199）和浅灰正文标签
//  - 两处 45° 浅灰大字水印 CONFIDENTIAL（跨同页重复 2 次 → 被 learnWatermarkStrings 学到）
const WATERMARK_TEXT = 'CONFIDENTIAL';
const WATERMARK_PDF = {
  width: 600,
  height: 400,
  grayRect: { x: 24, y: 24, w: 240, h: 10 }, // PDF 用户坐标（左下原点）
};
function makeWatermarkedPdf() {
  const r = WATERMARK_PDF.grayRect;
  const content = [
    'BT /F1 12 Tf 28 370 Td (Normal body text line for median size.) Tj ET',
    'BT /F1 12 Tf 28 350 Td (Another normal body text line for median size.) Tj ET',
    '0.78 0.78 0.78 rg',
    `${r.x} ${r.y} ${r.w} ${r.h} re f`,
    'BT /F1 12 Tf 24 54 Td (Light gray table label text) Tj ET',
    '0.62 0.62 0.62 rg',
    `BT /F1 34 Tf 0.7071 0.7071 -0.7071 0.7071 160 150 Tm (${WATERMARK_TEXT}) Tj ET`,
    `BT /F1 34 Tf 0.7071 0.7071 -0.7071 0.7071 300 140 Tm (${WATERMARK_TEXT}) Tj ET`,
  ].join('\n');
  return makeMinimalPdf({ content, mediaBox: `0 0 ${WATERMARK_PDF.width} ${WATERMARK_PDF.height}` });
}

function sseData(payload) {
  return 'data: ' + JSON.stringify(payload) + '\n\n';
}

/** 把完整译文切成 n 片（按码点切，避免切断代理对） */
function splitForStream(text, n) {
  const chars = Array.from(text);
  const size = Math.max(1, Math.ceil(chars.length / n));
  const pieces = [];
  for (let i = 0; i < chars.length; i += size) pieces.push(chars.slice(i, i + size).join(''));
  return pieces;
}

/**
 * 按分片、带延迟地写 SSE（mode 决定夹具行为）：
 *  - 'normal'  ：先发一条 reasoning_content 增量（证明推理原文被忽略），正文分片间隔
 *                > 50ms 节流窗口，[DONE] 前再压一段长延迟，让「首个增量进入 DOM」
 *                与「完成」之间有可观测的时间差
 *  - 'burst'   ：分片密集到达，用于断言 DOM 更新次数被节流合并
 *  - 'think'   ：先推 3 段推理（每段间隔 > 1s，驱动「思考中 · Ns」）再推正文
 *  - 'abortmid'：吐 2 片正文后 destroy() 掐断连接（模拟超时/断网），半截必须留在 DOM
 *  - 'empty'   ：只有推理 + [DONE]，正文为空 → 声明流式却解析为空
 */
async function writeSseStream(res, full, mode) {
  const write = (payload) => {
    if (res.destroyed || res.writableEnded) return false;
    res.write(sseData(payload));
    return true;
  };
  if (mode === 'think') {
    for (const piece of splitForStream(STREAM_REASONING, 3)) {
      await sleep(1100);
      if (!write({ choices: [{ delta: { reasoning_content: piece } }] })) return;
    }
  } else {
    if (!write({ choices: [{ delta: { reasoning_content: STREAM_REASONING } }] })) return;
  }
  if (mode === 'empty') {
    if (res.destroyed || res.writableEnded) return;
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  // 稀疏分片：让「进行中」持续 8 秒以上（验证显式状态驱动的长耗时提示，不靠占位文案比较）
  if (mode === 'slow') {
    for (const piece of splitForStream(full, 5)) {
      await sleep(1800);
      if (!write({ choices: [{ delta: { content: piece } }] })) return;
    }
    if (res.destroyed || res.writableEnded) return;
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  const pieces = splitForStream(full, mode === 'burst' ? 8 : 5);
  for (let i = 0; i < pieces.length; i++) {
    await sleep(mode === 'burst' ? 5 : STREAM_CHUNK_DELAY_MS);
    if (!write({ choices: [{ delta: { content: pieces[i] } }] })) return;
    // 半截中断：给客户端 200ms 把前两片渲染出来，然后掐断连接（不写 [DONE]）
    if (mode === 'abortmid' && i === 1) {
      await sleep(200);
      res.destroy();
      return;
    }
  }
  if (mode !== 'burst') await sleep(STREAM_TAIL_DELAY_MS);
  if (res.destroyed || res.writableEnded) return;
  res.write('data: [DONE]\n\n');
  res.end();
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
<!-- 预取用例（ticket #77）：短文本 → 图标出现即预取；长文本 → 不预取；
     [prefail] → mock 返回 400，预取失败必须完全静默 -->
<p id="prefetch-target">${PREFETCH_TEXT}</p>
<p id="prefetch-long">${PREFETCH_LONG_TEXT}</p>
<p id="prefetch-fail">${PREFETCH_FAIL_TEXT}</p>
<p id="prefetch-cancel">${PREFETCH_CANCEL_TEXT}</p>
<p id="prefetch-off">${PREFETCH_OFF_TEXT}</p>
<p id="prefetch-inflight">${PREFETCH_INFLIGHT_TEXT}</p>
<div class="code-wrap">
  <pre><code>go build -o lattice ./cmd/server</code></pre>
  <div class="hover-tip shown" id="tip" role="tooltip">Copy code to clipboard</div>
  <div class="sr-only" id="sr">Copy code to clipboard</div>
  <div role="tooltip" id="role-tip">Copy code to clipboard</div>
  <div aria-hidden="true" id="aria-hidden">Copy code to clipboard</div>
  <button type="button" id="copy-btn">Copy code</button>
</div>
<!-- GitHub 把整个 README 包在 .js-snippet-clipboard-copy-unpositioned 里：
     祖先命中 [class*=clipboard] 不得导致整块正文被跳过（回归守卫）；内部含 tooltip 标记也不得整块跳过 -->
<div class="js-snippet-clipboard-copy-unpositioned" style="padding:8px">
  <p id="readme-para">Use the Desktop App to research, write, review code and carry out tasks.</p>
  <span data-component="Tooltip" aria-hidden="true" popover="auto">Copy code to clipboard</span>
</div>
<p id="real-para">Point a client at the server and register the first account.</p>
<div style="position:absolute;left:8px;bottom:8px;width:420px" id="abs-panel">
  <p id="abs-wide">This paragraph sits in a wide absolutely positioned panel and must still be translated.</p>
</div>
<div style="position:absolute;left:8px;top:8px;width:200px;height:36px" id="abs-short">${ABS_SHORT_TEXT}</div>
</body></html>`;

  // 选段模式预取夹具（ticket #78）：首屏内 3 个短块 + 1 个超门槛块 + 1 个首屏外块。
  // 视口内可预取的正好 3 个 → 请求数必须是 3，且不点也会发。
  const pickerHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Picker Prefetch</title>
<style>body{font:16px system-ui;margin:0;padding:24px;max-width:720px}</style></head>
<body>
<p id="pk-a">${PICKER_SHORT_A}</p>
<p id="pk-b">${PICKER_SHORT_B}</p>
<p id="pk-c">${PICKER_SHORT_C}</p>
<p id="pk-long">${PICKER_LONG_TEXT}</p>
<p id="pk-far" style="margin-top:2400px">${PICKER_FAR_TEXT}</p>
</body></html>`;

  // 取消夹具：首屏内 3 个慢速短块。预取预算只有 2 路 → 2 条在途、1 条排队；
  // Esc 退出必须把在途的两条 truly 中止（mock 观测到连接提前关闭），排队的那条不得发车。
  const pickerCancelHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Picker Cancel</title>
<style>body{font:16px system-ui;margin:0;padding:24px;max-width:720px}</style></head>
<body>
<p id="ck-a">${PICKER_SLOW_A}</p>
<p id="ck-b">${PICKER_SLOW_B}</p>
<p id="ck-c">${PICKER_SLOW_C}</p>
</body></html>`;

  // 区块骨架夹具（spec #72「骨架出现但译文一次性插入」）：整页只有一个块，且 203 码点 > 100，
  // 所以进入选段模式不会预取它 —— 点击必然走真实请求，「pending 骨架」也就必然出现。
  const skeletonHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Block Skeleton</title>
<style>body{font:16px system-ui;margin:0;padding:24px;max-width:720px}</style></head>
<body>
<p id="sk-block">${SKELETON_TEXT}</p>
</body></html>`;

  // 控件附属文本按子树过滤夹具（issue #82 / ticket #83）：
  // 与 GitHub 代码块复制控件相同的形态——普通 <div>（自身无任何属性/类名）只包着
  // <button aria-labelledby="…"> 和 <span data-component="Tooltip" aria-hidden="true"
  // popover="auto">Copy code to clipboard</span> 兄弟节点；另有一个混排容器（tooltip + 正常段落）
  // 与 .js-snippet-clipboard-copy-unpositioned 包裹的 README 正文（内部也放 tooltip 标记）。
  const controlSubtextHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Control Subtext</title>
<style>
  body { font:16px system-ui; margin:0; padding:24px; max-width:720px; }
  .gh-copy-stage > div { display:inline-block; padding:12px; }
  [data-component="Tooltip"] { display:inline-block; }
  #gh-mixed { padding:12px; }
  #gh-mixed p { margin:0; }
</style></head>
<body>
<section class="gh-copy-stage">
  <div>
    <button data-component="IconButton" type="button" aria-labelledby="_r_l_" id="gh-copy-btn">
      <svg data-component="Octicon" aria-hidden="true" width="16" height="16"></svg>
    </button>
    <span data-component="Tooltip" class="prc-TooltipV2-Tooltip-tLeuB CopyToClipboardIconButton-module_cDNttW_tooltip" aria-hidden="true" id="_r_l_" aria-label="Copy code to clipboard" popover="auto">${GITHUB_TOOLTIP_TEXT}</span>
  </div>
</section>
<div id="gh-mixed">
  <p id="gh-mixed-para">${CONTROL_MIXED_TEXT}</p>
  <button type="button" aria-labelledby="_r_m_" id="gh-mixed-btn"><svg aria-hidden="true" width="16" height="16"></svg></button>
  <span data-component="Tooltip" aria-hidden="true" id="_r_m_" aria-label="Copy code to clipboard" popover="auto">${GITHUB_TOOLTIP_TEXT}</span>
</div>
<div class="js-snippet-clipboard-copy-unpositioned" style="padding:8px">
  <p id="control-readme-para">Use the Desktop App to research, write, review code and carry out tasks.</p>
  <span data-component="Tooltip" aria-hidden="true" popover="auto">${GITHUB_TOOLTIP_TEXT}</span>
</div>
</body></html>`;

  // 长 README 夹具：article 内额外放 32 个段落（见顶部 GH_README_EXTRA_COUNT 说明），
  // 使整篇超过普通分组容器的 30 块上限，验证「按 ] / Alt+滚轮放大仍能选到整篇 README article」。
  const ghReadmeExtraHtml = Array.from({ length: GH_README_EXTRA_COUNT }, (_, i) =>
    `<p id="gh-extra-${i}">README extra paragraph ${i} for long article container expansion.</p>`
  ).join('\n      ');

  // GitHub 风格 README 夹具（issue #95）：main 包住卡片 + 侧栏（复刻真实 GitHub 结构：
  // main 里除 README 外还有页签栏、文件列表/侧栏）+ 外层卡片 + 页签栏 + 带 clipboard 类名的
  // 正文包装 div + article.markdown-body（标题/段落/链接/普通单元格/只含行内代码的单元格）+
  // 大片空白内边距 + 只含按钮与 tooltip 的控件外壳 + 仅类名为 tooltip 且含 <p> 的容器。
  const githubReadmeHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>GitHub README Picker</title>
<style>
  body { margin:0; padding:24px; background:#f6f8fa; font:16px/1.45 system-ui; }
  #gh-main { display:flex; gap:16px; align-items:flex-start; max-width:736px; }
  #gh-readme-card { flex:1 1 auto; min-width:0; max-width:520px; background:#fff; border:1px solid #d0d7de; border-radius:8px; padding:16px; }
  #gh-sidebar { flex:0 0 180px; padding:16px 16px 90px; background:#fff; border:1px solid #d0d7de; }
  #gh-sidebar h2 { margin:0 0 8px; font-size:18px; }
  #gh-sidebar p { margin:0; }
  .gh-tabs { display:flex; gap:16px; padding:8px 4px 12px; border-bottom:1px solid #d0d7de; }
  .gh-tabs a { color:#0969da; text-decoration:none; }
  .gh-controls { position:relative; padding:10px; margin:10px 0; border:1px dashed #d0d7de; }
  .gh-controls button { width:24px; height:24px; }
  .gh-tooltip { display:inline-block; padding:2px 4px; margin-left:8px; font-size:12px; }
  .gh-class-tooltip { padding:8px; margin:8px 0; border:1px solid #d0d7de; }
  .gh-class-tooltip p { margin:0; }
  #gh-clipboard-wrap { padding:16px; }
  #gh-readme-body { padding:24px 100px 24px 24px; border:1px solid #eaeef2; }
  #gh-readme-body h1 { margin:0 0 12px; font-size:28px; }
  #gh-readme-body p { margin:0 0 12px; }
  #gh-readme-body table { border-collapse:collapse; width:100%; }
  #gh-readme-body td { border:1px solid #d0d7de; padding:8px 10px; }
  #gh-readme-body code { background:#f6f8fa; padding:1px 4px; }
</style></head>
<body>
<main id="gh-main">
<div id="gh-readme-card">
  <div class="gh-tabs" id="gh-tabs" role="tablist">
    <a role="tab" id="gh-tab-readme" href="#readme">README</a>
    <a role="tab" id="gh-tab-license" href="#license">License</a>
  </div>
  <div class="gh-controls" id="gh-control-shell">
    <button type="button" id="gh-shell-btn" aria-labelledby="_gh_tip_"><svg width="12" height="12"></svg></button>
    <span class="gh-tooltip" id="_gh_tip_" data-component="Tooltip" aria-hidden="true">${GITHUB_TOOLTIP_TEXT}</span>
  </div>
  <div class="gh-class-tooltip" id="gh-class-tooltip"><p id="gh-class-tooltip-p">${GH_CLASS_TOOLTIP_TEXT}</p></div>
  <div class="js-snippet-clipboard-copy-unpositioned" id="gh-clipboard-wrap">
    <article class="markdown-body" id="gh-readme-body">
      <h1 id="gh-title">${GH_README_TITLE}</h1>
      <p id="gh-desc">${GH_README_PARA} <a id="gh-link" href="https://example.com/docs">${GH_README_LINK}</a> ${GH_README_PARA_TAIL}</p>
      <p id="gh-links"><a id="gh-links-a" href="#one">${GH_README_LINKS_A}</a> · <a id="gh-links-b" href="#two">${GH_README_LINKS_B}</a></p>
      <table>
        <tbody>
          <tr>
            <td id="gh-cell-plain">${GH_README_CELL_PLAIN}</td>
            <td id="gh-cell-code"><code>${GH_README_CELL_CODE}</code></td>
            <td id="gh-cell-mixed">Run <code>${GH_README_CELL_MIXED_CODE}</code> to start.</td>
          </tr>
        </tbody>
      </table>
      ${ghReadmeExtraHtml}
    </article>
  </div>
</div>
<aside id="gh-sidebar">
  <h2 id="gh-sidebar-title">About</h2>
  <p id="gh-sidebar-desc">Repository sidebar description text.</p>
</aside>
</main>
</body></html>`;

  // 通用非 GitHub 页面（issue #99）：无 article、无 markdown-body。
  // 覆盖导航链接/正文内链接/纯链接段落与列表/普通 header（标题可框、站点页眉链接不可框）/
  // 小尺寸 absolute 信息卡片与图注/混合代码段落/纯代码单元格与纯代码段落。
  const genericPageHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Generic Page</title>
<style>
  body { margin:0; padding:24px; font:16px/1.45 system-ui; max-width:720px; }
  nav { display:flex; gap:12px; padding:8px; background:#f6f8fa; }
  header { padding:8px 0 12px; }
  header h1 { margin:0 0 4px; font-size:24px; }
  header p { margin:0 0 4px; }
  #gp-post { position:relative; padding-right:260px; min-height:460px; }
  #gp-para { margin:0 0 12px; }
  #gp-links { margin:0 0 12px; }
  #gp-refs { margin:0 0 12px; }
  #gp-float { position:absolute; right:0; top:150px; width:200px; height:36px; padding:6px; box-sizing:border-box; background:#fffbe6; border:1px solid #d0d7de; }
  #gp-caption { position:absolute; right:0; top:230px; width:220px; height:28px; margin:0; background:#eef6ff; border:1px solid #d0d7de; }
  table { border-collapse:collapse; margin:8px 0 12px; }
  td { border:1px solid #d0d7de; padding:8px 10px; }
  code { background:#f6f8fa; padding:1px 4px; }
  footer { padding-top:12px; }
</style></head>
<body>
<nav id="gp-nav"><a id="gp-nav-link" href="#home">${GP_NAV_LINK}</a><a id="gp-nav-link2" href="#archive">Archive</a></nav>
<header id="gp-head">
  <h1 id="gp-head-title">${GP_HEAD_TITLE}</h1>
  <p id="gp-head-sub">${GP_HEAD_SUB}</p>
  <a id="gp-head-link" href="#signin">${GP_HEAD_LINK}</a>
</header>
<main id="gp-main">
  <div class="post" id="gp-post">
    <p id="gp-para">This paragraph has an inline <a id="gp-link" href="#doc">documentation link</a> inside it.</p>
    <p id="gp-links"><a id="gp-links-a" href="#x">Reference One</a> · <a id="gp-links-b" href="#y">Reference Two</a></p>
    <ul id="gp-refs">
      <li id="gp-ref-one"><a id="gp-ref-one-link" href="#r1">${GP_REF_ONE}</a></li>
      <li id="gp-ref-two"><a id="gp-ref-two-link" href="#r2">${GP_REF_TWO}</a></li>
    </ul>
    <p id="gp-mixed-code">Run <code>npm install</code> to start the app.</p>
    <p id="gp-pure-code"><code>${GP_PURE_CODE}</code></p>
    <table>
      <tbody>
        <tr>
          <td id="gp-cell-code"><code>${GP_CELL_CODE}</code></td>
          <td id="gp-cell-plain">${GP_CELL_PLAIN}</td>
        </tr>
      </tbody>
    </table>
    <div id="gp-float">${GP_FLOAT_TEXT}</div>
    <p id="gp-caption">${GP_CAPTION_TEXT}</p>
  </div>
</main>
<footer id="gp-foot"><a id="gp-foot-link" href="#privacy">${GP_FOOT_LINK}</a></footer>
</body></html>`;

  // 行间缝隙与留白夹具（issue #99）：用 flex column + gap 精确制造 6px / 24px 间距（不受 margin 折叠影响）。
  const spacingHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Spacing Page</title>
<style>
  body { margin:0; padding:24px; font:16px/1.45 system-ui; }
  .group { width:420px; }
  .gap6 { display:flex; flex-direction:column; gap:6px; }
  .gap24 { display:flex; flex-direction:column; gap:24px; margin-top:40px; }
  .group p { margin:0; }
</style></head>
<body>
<div class="group gap6" id="gap6-group">
  <p id="gap-a">${GAP_SMALL_A}</p>
  <p id="gap-b">${GAP_SMALL_B}</p>
</div>
<div class="group gap24" id="gap24-group">
  <p id="big-a">${GAP_BIG_A}</p>
  <p id="big-b">${GAP_BIG_B}</p>
</div>
<div style="height:900px"></div>
</body></html>`;

  // 折叠 details 夹具（issue #99）：折叠态只收集/命中 summary，展开后内部段落参与。
  const detailsHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Details Page</title>
<style>
  body { margin:0; padding:24px; font:16px/1.45 system-ui; max-width:620px; }
  #det-closed { padding-bottom:24px; }
  summary { cursor:pointer; }
  p { margin:8px 0; }
</style></head>
<body>
<details id="det-closed">
  <summary id="det-summary">${DETAILS_SUMMARY}</summary>
  <p id="det-hidden">${DETAILS_HIDDEN}</p>
</details>
<details id="det-open" open>
  <summary id="det-open-summary">${DETAILS_OPEN_SUMMARY}</summary>
  <p id="det-open-para">${DETAILS_OPEN_PARA}</p>
</details>
</body></html>`;

  // 全 div SPA + 卡片/提示框容器夹具（issue #99）：默认只框叶子 div；按 ]/方向键/Alt+滚轮放大到卡片，
  // 点击批量翻译容器内全部叶子块；按 [/方向键缩回；鼠标大幅移出（命中容器外块或远空白）自动重置。
  const divSpaHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Div SPA</title>
<style>
  body { margin:0; padding:40px; font:16px/1.45 system-ui; }
  #spa-nav { display:flex; gap:12px; margin-bottom:16px; }
  #spa-card { width:480px; padding:32px; background:#fff; border:1px solid #d0d7de; border-radius:8px; }
  #spa-card .layout { display:flex; flex-direction:column; gap:12px; }
  #spa-card .leaf { padding:4px 0; }
  #spa-btn { margin-top:18px; }
  #spa-outside { width:480px; padding:8px 0; margin:40px 0 0; }
</style></head>
<body>
<div id="spa-shell">
  <nav id="spa-nav"><a id="spa-nav-link" href="#">Nav Home</a></nav>
  <main id="spa-main">
    <div id="spa-card">
      <div class="layout">
        <div class="leaf" id="spa-a">${SPA_A}</div>
        <div class="leaf" id="spa-b">${SPA_B}</div>
        <div class="leaf" id="spa-c">${SPA_C}</div>
      </div>
      <button type="button" id="spa-btn">${SPA_BUTTON_TEXT}</button>
    </div>
    <p id="spa-outside">${SPA_OUTSIDE}</p>
  </main>
</div>
</body></html>`;

  // 长页滚动 + fixed 祖先卡片夹具（issue #99）：滚动后按最后指针重新命中；fixed 卡片内段落不随滚动偏移。
  const longPageHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Long Page</title>
<style>
  body { margin:0; padding:0; font:16px/1.45 system-ui; width:700px; }
  #long-a, #long-b { margin:0; padding:8px; width:420px; }
  #long-b { margin-top:340px; }
  #fixed-card { position:fixed; right:16px; top:120px; width:220px; padding:8px; background:#fff; border:1px solid #d0d7de; }
  #fixed-card p { margin:0; }
</style></head>
<body>
<p id="long-a">${LONG_A}</p>
<p id="long-b">${LONG_B}</p>
<div style="height:1400px"></div>
<div id="fixed-card"><p id="fixed-para">${FIXED_PARA}</p></div>
</body></html>`;

  // 内容脚本交互夹具（ticket #93）：图片选区 user-select / 剪贴板兜底 / 看门狗。
  const interactionsHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Interactions</title>
<style>body{font:16px system-ui;margin:0;padding:24px;max-width:720px}</style></head>
<body>
<p id="interaction-text">Interaction fixture paragraph for clipboard and popup checks.</p>
</body></html>`;

  const pdfBytes = makeMinimalPdf();
  // 第二份单页 PDF（PDF 单段骨架用例）：单行 10pt、105 码点、带 [delay] 标记。
  // 文本来自字符串字面量，不含需要转义的括号，可以直接嵌进 PDF 字符串。
  const slowPdfBytes = makeMinimalPdf({
    content: `BT /F1 10 Tf 24 100 Td (${PDF_SKELETON_TEXT}) Tj ET`,
    mediaBox: '0 0 900 200',
  });
  const bulletPdfBytes = makeBulletPdf();
  const overlayPdfBytes = makeOverlayPdf();
  const watermarkedPdfBytes = makeWatermarkedPdf();
  const server = createServer((req, res) => {
    if (req.url === '/test.pdf' || req.url === '/slow.pdf' || req.url === '/bullets.pdf' ||
        req.url === '/overlay.pdf' || req.url === '/watermarked.pdf') {
      const bytes = {
        '/test.pdf': pdfBytes,
        '/slow.pdf': slowPdfBytes,
        '/bullets.pdf': bulletPdfBytes,
        '/overlay.pdf': overlayPdfBytes,
        '/watermarked.pdf': watermarkedPdfBytes,
      }[req.url];
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': bytes.length,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
      });
      res.end(bytes);
      return;
    }
    if (req.url === '/picker' || req.url === '/picker-cancel' || req.url === '/skeleton' ||
        req.url === '/control-subtext' || req.url === '/interactions' || req.url === '/github-readme' ||
        req.url === '/generic-page' || req.url === '/spacing-page' || req.url === '/details-page' ||
        req.url === '/div-spa' || req.url === '/long-page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const html = {
        '/picker': pickerHtml,
        '/picker-cancel': pickerCancelHtml,
        '/skeleton': skeletonHtml,
        '/control-subtext': controlSubtextHtml,
        '/interactions': interactionsHtml,
        '/github-readme': githubReadmeHtml,
        '/generic-page': genericPageHtml,
        '/spacing-page': spacingHtml,
        '/details-page': detailsHtml,
        '/div-spa': divSpaHtml,
        '/long-page': longPageHtml,
      }[req.url];
      res.end(html);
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
        const burst = userText.includes('[burst]');
        const isThink = userText.includes('[think]');
        const isEmptySse = userText.includes('[sseempty]');
        const isAbort = userText.includes('[abortmid]');
        const isSlow = userText.includes('[slow]');
        const record = {
          text: userText,
          stream: parsed?.stream === true,
          earlyClose: false,
          // 响应体已完整写出：预取用例据此判断「结果已经回到内容脚本」，避免按固定时长猜
          finished: false,
        };
        // [abortmid] 只在首次请求时掐断：重试（同文本第二次请求）必须能成功
        const abortThisTime = isAbort && !fixtureState.requests.some((r) => r.text === userText);
        fixtureState.requests.push(record);
        // [prefail]：预取失败静默用例的注入点。4xx 不重试 → 失败确定且很快。
        if (userText.includes('[prefail]')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'mock rejects this text' } }));
          return;
        }
        const wantsSse = parsed?.stream === true && (
          burst || isThink || isEmptySse || isAbort || isSlow || userText.includes('[stream]')
        );
        if (wantsSse) {
          let mode = 'normal';
          if (burst) mode = 'burst';
          else if (isThink) mode = 'think';
          else if (isEmptySse) mode = 'empty';
          else if (isSlow) mode = 'slow';
          else if (abortThisTime) mode = 'abortmid';
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          // 观测「客户端提前断开」：后台中止在途请求时 fetch 会真的断开连接
          res.on('close', () => {
            if (!res.writableEnded) {
              fixtureState.earlyCloses++;
              record.earlyClose = true;
            }
          });
          writeSseStream(res, '[译]' + userText, mode).catch(() => {
            /* 客户端提前断开：忽略 */
          });
          return;
        }
        // [delay]：慢一点返回普通 JSON，制造「预取还在途中，用户已经点了」的窗口，
        // 用来验证同键在途去重（点击复用那一次请求，而不是再发一次）
        if (userText.includes('[delay]')) {
          setTimeout(() => {
            if (res.destroyed || res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '[译]' + userText } }] }));
            record.finished = true;
          }, 2000);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '[译]' + userText } }] }));
        record.finished = true;
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve) => server.listen(FIXTURE_PORT, '127.0.0.1', () => resolve({ server, state: fixtureState })));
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
  const fixtureState = fixture.state;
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

    // 2.1.1) 「流式输出」开关：默认开启（config.js 默认值 → 设置页控件）
    const streamSwitch = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.getElementById('streamOutput');
        return JSON.stringify({ exists: !!el, checked: !!(el && el.checked), label: el ? (el.closest('label') || {}).textContent : '' });
      })()`,
      returnByValue: true,
    }, optSession);
    const streamSwitchState = JSON.parse(streamSwitch.result?.result?.value || '{}');
    check('设置页「流式输出」开关存在且默认开启',
      streamSwitchState.exists === true && streamSwitchState.checked === true &&
        String(streamSwitchState.label).includes('流式输出'),
      JSON.stringify(streamSwitchState));

    // 2.1.2) 「预翻译」开关：默认开启 + 内联隐私说明；本地模式下置灰并解释原因
    const prefetchSwitch = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.getElementById('prefetchTranslation');
        const row = el ? el.closest('.form-row') : null;
        const hint = document.getElementById('prefetchLocalHint');
        return JSON.stringify({
          exists: !!el,
          checked: !!(el && el.checked),
          disabled: !!(el && el.disabled),
          row: row ? row.textContent : '',
          localHintHidden: !!(hint && hint.hidden),
        });
      })()`,
      returnByValue: true,
    }, optSession);
    const prefetchSwitchState = JSON.parse(prefetchSwitch.result?.result?.value || '{}');
    check('设置页「预翻译」开关存在且远程默认开启，内联说明会把未点击的短文本发给 API',
      prefetchSwitchState.exists === true && prefetchSwitchState.checked === true &&
        prefetchSwitchState.disabled === false &&
        String(prefetchSwitchState.row).includes('未点击的短文本发送到翻译 API') &&
        String(prefetchSwitchState.row).includes('只存在内存'),
      JSON.stringify(prefetchSwitchState));
    check('远程模式下不显示「本地模式暂不支持预取」说明',
      prefetchSwitchState.localHintHidden === true, JSON.stringify(prefetchSwitchState));

    // 切到本地模式再切回：复选框必须置灰并给出原因（只验证界面表达，不保存设置）
    const localModeState = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.getElementById('prefetchTranslation');
        const hint = document.getElementById('prefetchLocalHint');
        const local = document.getElementById('modeLocal');
        local.checked = true;
        local.dispatchEvent(new Event('change'));
        const snapshot = {
          disabled: !!(el && el.disabled),
          hintVisible: !!(hint && !hint.hidden),
          hintText: hint ? hint.textContent : '',
        };
        const remote = document.getElementById('modeRemote');
        remote.checked = true;
        remote.dispatchEvent(new Event('change'));
        snapshot.restoredEnabled = !(el && el.disabled);
        snapshot.restoredHintHidden = !!(hint && hint.hidden);
        return JSON.stringify(snapshot);
      })()`,
      returnByValue: true,
    }, optSession);
    const localMode = JSON.parse(localModeState.result?.result?.value || '{}');
    check('本地模式：预翻译开关置灰并说明「本地模式暂不支持预取」',
      localMode.disabled === true && localMode.hintVisible === true &&
        String(localMode.hintText).includes('本地模式暂不支持预取'),
      JSON.stringify(localMode));
    check('切回远程模式：预翻译开关恢复可交互、原因说明撤下',
      localMode.restoredEnabled === true && localMode.restoredHintHidden === true,
      JSON.stringify(localMode));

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
      renderCompletedText(res.translation);
      return res.translation;
    })()`);
    check('选区翻译返回 mock 译文', translated === EXPECTED, String(translated));
    const popupText = await evalInWorld(`(document.getElementById('ai-translator-popup') || {}).innerText || ''`);
    check('弹窗渲染出译文', String(popupText).includes(EXPECTED), String(popupText).slice(0, 120));

    // 弹窗布局/配色契约（原 interaction-guards / popup-layout 源码正则守卫 → 真实计算样式）
    const popupStyleRaw = await evalInWorld(`(function(){
      var popup = document.getElementById('ai-translator-popup');
      if (!popup) return JSON.stringify({ exists: false });
      var popupStyle = getComputedStyle(popup);
      var textEl = popup.querySelector('.translated-text');
      var textStyle = textEl ? getComputedStyle(textEl) : null;
      var srcEl = popup.querySelector('.translator-src');
      var srcStyle = srcEl ? getComputedStyle(srcEl) : null;
      return JSON.stringify({
        exists: true,
        display: popupStyle.display,
        overflowY: textStyle ? textStyle.overflowY : '',
        minHeight: textStyle ? textStyle.minHeight : '',
        color: textStyle ? textStyle.color : '',
        avatar: !!popup.querySelector('.translator-avatar'),
        srcExists: !!srcEl,
        srcMarginLeft: srcStyle ? srcStyle.marginLeft : ''
      });
    })()`);
    const popupStyle = typeof popupStyleRaw === 'string' && popupStyleRaw.startsWith('{')
      ? JSON.parse(popupStyleRaw) : null;
    check('弹窗布局：flex 列布局 + 译文区内部滚动（overflow-y:auto / min-height:0）',
      !!popupStyle && popupStyle.exists === true &&
        popupStyle.display === 'flex' && popupStyle.overflowY === 'auto' &&
        popupStyle.minHeight === '0px',
      JSON.stringify(popupStyle));
    check('弹窗配色与气泡结构：正文固定高对比色、无头像列、原文气泡无左缩进',
      !!popupStyle && popupStyle.color === 'rgb(43, 45, 66)' &&
        popupStyle.avatar === false &&
        (!popupStyle.srcExists || popupStyle.srcMarginLeft === '0px'),
      JSON.stringify(popupStyle));

    // 4.0) 流式最小闭环：真实 SSE 分片 + 延迟 → 长连接增量 → 弹窗 DOM
    // 时刻用页面内 performance.now() 记录，避免 Node 侧轮询间隔掩盖先后关系。
    // 断言的是顺序：首个（不完整的）增量进入 DOM 的时刻早于完成。
    const installStreamProbe = () => evalInWorld(`(function(){
      if (window.__streamProbeObserver) window.__streamProbeObserver.disconnect();
      window.__streamProbe = { expected: '', first: 0, firstText: '', firstLen: 0, complete: 0,
        updates: 0, finalText: '', seen: [], sawCursor: false, streamState: null, finalWrites: 0 };
      var probe = window.__streamProbe;
      var mo = new MutationObserver(function(){
        var el = document.querySelector('#ai-translator-popup .translated-text');
        if (!el) return;
        if (document.querySelector('#ai-translator-popup .translator-cursor')) probe.sawCursor = true;
        var t = el.textContent || '';
        if (!t || t.indexOf('正在翻译') >= 0 || t.indexOf('⏳') >= 0) return;
        probe.updates++;
        probe.seen.push(t.length);
        if (!probe.first) { probe.first = performance.now(); probe.firstText = t; probe.firstLen = t.length; }
        // 流式期间的无障碍状态：忙碌 + 暂停播报
        if (!probe.streamState && probe.sawCursor) {
          probe.streamState = {
            busy: el.getAttribute('aria-busy'),
            live: el.getAttribute('aria-live'),
            cursor: true,
          };
        }
        if (probe.expected && t === probe.expected && !probe.complete) {
          probe.complete = performance.now();
          probe.finalText = t;
          probe.finalWrites++;
        } else if (probe.expected && t === probe.expected) {
          probe.finalWrites++;
        }
      });
      mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      window.__streamProbeObserver = mo;
      return 'ok';
    })()`);
    const startStreamTranslation = (text, expected) => evalInWorld(`(function(){
      if (typeof translateTextDirectly !== 'function') return 'MISSING translateTextDirectly';
      window.__streamProbe.expected = ${JSON.stringify(expected)};
      translateTextDirectly(${JSON.stringify(text)});
      return 'started';
    })()`);
    const readStreamProbe = async () => {
      const raw = await evalInWorld('JSON.stringify(window.__streamProbe || null)');
      if (typeof raw !== 'string' || raw[0] !== '{') return null;
      return JSON.parse(raw);
    };
    const waitStreamComplete = async (maxMs) => {
      const startedAt = Date.now();
      let probe = null;
      while (Date.now() - startedAt < maxMs) {
        await sleep(50);
        probe = await readStreamProbe();
        if (probe && probe.complete) return probe;
      }
      return probe;
    };

    await installStreamProbe();
    const streamStarted = await startStreamTranslation(STREAM_TEXT, STREAM_EXPECTED);
    check('流式用例已启动（translateTextDirectly 可达）', streamStarted === 'started', String(streamStarted));
    const streamProbe = await waitStreamComplete(8000);
    check('流式：首个增量进入弹窗 DOM 的时刻早于完成（首段不完整却已可见）',
      !!streamProbe && streamProbe.first > 0 && streamProbe.complete > 0 &&
        streamProbe.first < streamProbe.complete &&
        streamProbe.firstLen > 0 && streamProbe.firstLen < STREAM_EXPECTED.length,
      JSON.stringify(streamProbe && {
        firstMs: Math.round(streamProbe.first),
        completeMs: Math.round(streamProbe.complete),
        firstLen: streamProbe.firstLen,
        expectedLen: STREAM_EXPECTED.length
      }));
    if (streamProbe && streamProbe.first > 0) {
      console.log(`  · 流式时序：首增量 ${Math.round(streamProbe.first)}ms / 完成 ${Math.round(streamProbe.complete)}ms` +
        `（首段可见时 ${streamProbe.firstLen}/${STREAM_EXPECTED.length} 字符）`);
    }
    check('流式：完成文本与网关返回的完整译文逐字一致',
      !!streamProbe && streamProbe.finalText === STREAM_EXPECTED,
      String(streamProbe && streamProbe.finalText).slice(0, 160));
    const streamPopupText = await evalInWorld(`(document.getElementById('ai-translator-popup') || {}).innerText || ''`);
    check('流式：结果区始终不含模型推理原文',
      !!streamProbe && !String(streamProbe.firstText).includes(STREAM_REASONING) &&
        !String(streamProbe.finalText).includes(STREAM_REASONING) &&
        !String(streamPopupText).includes(STREAM_REASONING),
      String(streamPopupText).slice(0, 160));

    // 4.0.1) 节流：分片密集到达时结果区不是每片重排一次（8 片 → DOM 更新次数上限 4）
    await installStreamProbe();
    const burstStarted = await startStreamTranslation(BURST_TEXT, BURST_EXPECTED);
    check('节流用例已启动', burstStarted === 'started', String(burstStarted));
    const burstProbe = await waitStreamComplete(8000);
    check('流式：密集分片按 50ms 合并写入（DOM 更新次数远小于分片数 8）',
      !!burstProbe && burstProbe.complete > 0 && burstProbe.updates > 0 && burstProbe.updates <= 4,
      JSON.stringify(burstProbe && { updates: burstProbe.updates, seenLens: burstProbe.seen }));
    check('流式（密集分片）：最终文本逐字一致',
      !!burstProbe && burstProbe.finalText === BURST_EXPECTED,
      String(burstProbe && burstProbe.finalText).slice(0, 160));

    // 4.0.2) 未改造的一次性消息通道（侧边栏/整页/PDF 都走它）：网关真流式时仍拿完整整串
    const oneShotText = '[stream] One-shot callers still receive the complete translation.';
    const oneShotExpected = '[译]' + oneShotText;
    const oneShot = await evalInWorld(
      `chrome.runtime.sendMessage({ action: 'translate', text: ${JSON.stringify(oneShotText)} })`
    );
    check('一次性通道：网关真流式时仍返回完整整串（旧契约不变）',
      !!oneShot && oneShot.success === true && oneShot.translation === oneShotExpected,
      String(oneShot && oneShot.translation).slice(0, 160));

    // ==================== 4.0.3+) 流式健壮性（issue #75） ====================

    const readPopupState = async () => {
      const raw = await evalInWorld(`(function(){
        var popup = document.getElementById('ai-translator-popup');
        if (!popup) return JSON.stringify({ exists: false });
        var el = popup.querySelector('.translated-text');
        var bar = popup.querySelector('.translator-errorbar');
        var btn = bar ? bar.querySelector('button') : null;
        var status = popup.querySelector('.translator-status');
        return JSON.stringify({
          exists: true,
          text: el ? (el.textContent || '') : '',
          partial: el ? el.classList.contains('is-partial') : false,
          busy: el ? el.getAttribute('aria-busy') : null,
          live: el ? el.getAttribute('aria-live') : null,
          barVisible: !!bar && !bar.hidden,
          barText: bar ? (bar.textContent || '') : '',
          retryLabel: btn ? (btn.textContent || '') : '',
          hintVisible: !!status && !status.hidden,
          cursor: !!popup.querySelector('.translator-cursor')
        });
      })()`);
      if (typeof raw !== 'string' || raw[0] !== '{') return null;
      return JSON.parse(raw);
    };
    const waitPopup = async (predicate, maxMs) => {
      const startedAt = Date.now();
      let state = null;
      while (Date.now() - startedAt < maxMs) {
        await sleep(100);
        state = await readPopupState();
        if (state && predicate(state)) return state;
      }
      return state;
    };
    /** 求值一段返回 JSON 字符串的表达式并解析（跨世界传值只保证原始类型） */
    const evalJson = async (expression) => {
      const raw = await evalInWorld(expression);
      if (typeof raw !== 'string' || raw[0] !== '{') return null;
      return JSON.parse(raw);
    };
    const requestsFor = (text) => fixtureState.requests.filter((r) => r.text === text);
    const lastRequestFor = (text) => requestsFor(text)[requestsFor(text).length - 1] || null;

    // (1) 无障碍：流式期间忙碌 + 暂停播报 + 出现细竖线光标；完成时恢复播报
    check('流式：结果区出现细竖线光标', !!streamProbe && streamProbe.sawCursor === true,
      JSON.stringify(streamProbe && { sawCursor: streamProbe.sawCursor }));
    check('流式期间结果区标记忙碌（aria-busy=true）且暂停逐次播报（aria-live=off）',
      !!streamProbe && streamProbe.streamState &&
        streamProbe.streamState.busy === 'true' && streamProbe.streamState.live === 'off',
      JSON.stringify(streamProbe && streamProbe.streamState));
    const doneState = await readPopupState();
    check('完成时缓冲已停用播报并整段写入（aria-busy=false / aria-live=polite / 无光标）',
      !!doneState && doneState.busy === 'false' && doneState.live === 'polite' && doneState.cursor === false,
      JSON.stringify(doneState && { busy: doneState.busy, live: doneState.live, cursor: doneState.cursor }));

    // (2) 网关降级：无视 stream:true 返回普通 JSON → 只渲染一次全量，无光标、无错误条、不再发请求
    const jsonRequestsBefore = fixtureState.requests.length;
    await installStreamProbe();
    const jsonStarted = await startStreamTranslation(JSON_TEXT, '[译]' + JSON_TEXT);
    check('网关降级用例已启动', jsonStarted === 'started', String(jsonStarted));
    const jsonProbe = await waitStreamComplete(8000);
    check('网关降级 JSON：只渲染一次全量（无增量过程、无流式光标）',
      !!jsonProbe && jsonProbe.complete > 0 && jsonProbe.finalText === '[译]' + JSON_TEXT &&
        jsonProbe.updates === 1 && jsonProbe.sawCursor === false,
      JSON.stringify(jsonProbe && { updates: jsonProbe.updates, sawCursor: jsonProbe.sawCursor }));
    const jsonState = await readPopupState();
    check('网关降级 JSON：不出现错误条、不提示用户',
      !!jsonState && jsonState.barVisible === false && jsonState.text === '[译]' + JSON_TEXT,
      JSON.stringify(jsonState && { bar: jsonState.barVisible, text: String(jsonState.text).slice(0, 80) }));
    check('网关降级 JSON：只发一次请求（不重发、不只拿半截）',
      fixtureState.requests.length === jsonRequestsBefore + 1,
      `${fixtureState.requests.length - jsonRequestsBefore}`);

    // (3) 思考计时：推理阶段「思考中 · Ns」按秒刷新，推理原文始终不出现
    await installStreamProbe();
    const thinkStarted = await startStreamTranslation(THINK_TEXT, '[译]' + THINK_TEXT);
    check('思考计时用例已启动', thinkStarted === 'started', String(thinkStarted));
    const thinkSamples = [];
    for (let i = 0; i < 90; i++) {
      await sleep(100);
      const raw = await evalInWorld(
        `((document.querySelector('#ai-translator-popup .translated-text') || {}).textContent) || ''`
      );
      if (typeof raw === 'string' && raw) thinkSamples.push(raw);
      if (raw === '[译]' + THINK_TEXT) break;
    }
    const thinkingLabels = [...new Set(thinkSamples.filter((s) => /^思考中 · \d+s$/.test(s.trim())))];
    check('思考阶段显示「思考中 · Ns」并按秒刷新（观察到至少两个不同秒数）',
      thinkingLabels.length >= 2, JSON.stringify(thinkingLabels));
    check('思考计时：推理原文从不进入结果区',
      !thinkSamples.some((s) => s.includes(STREAM_REASONING)),
      JSON.stringify(thinkSamples.filter((s) => s.includes(STREAM_REASONING)).slice(0, 1)));
    const thinkProbe = await waitStreamComplete(10000);
    check('思考计时：正文到达后切换为流式渲染并完成',
      !!thinkProbe && thinkProbe.complete > 0 && thinkProbe.finalText === '[译]' + THINK_TEXT,
      String(thinkProbe && thinkProbe.finalText).slice(0, 120));

    // (3.5) 加载态由显式状态驱动：已有增量写入后，「耗时较长」提示依然有效
    await installStreamProbe();
    const slowStarted = await startStreamTranslation(SLOW_TEXT, '[译]' + SLOW_TEXT);
    check('长耗时用例已启动', slowStarted === 'started', String(slowStarted));
    let slowHintState = null;
    for (let i = 0; i < 130; i++) {
      await sleep(150);
      const state = await readPopupState();
      if (!state || !state.exists) continue;
      // 提示出现时结果区已经有增量内容（证明不再依赖「占位文案严格相等」判断）
      if (state.hintVisible && state.text.length > 0 && state.text !== '[译]' + SLOW_TEXT) {
        slowHintState = state;
        break;
      }
      if (state.text === '[译]' + SLOW_TEXT) break;
    }
    check('增量已写入后 8 秒「耗时较长」提示仍然有效（显式进行中状态驱动）',
      !!slowHintState && slowHintState.hintVisible === true && slowHintState.text.length > 0,
      JSON.stringify(slowHintState && { hint: slowHintState.hintVisible, len: slowHintState.text.length }));
    const slowProbe = await waitStreamComplete(15000);
    check('长耗时用例完成后正常出完整译文',
      !!slowProbe && slowProbe.finalText === '[译]' + SLOW_TEXT,
      String(slowProbe && slowProbe.finalText).slice(0, 120));
    const slowDoneState = await readPopupState();
    check('完成后「耗时较长」提示撤下',
      !!slowDoneState && slowDoneState.hintVisible === false,
      JSON.stringify(slowDoneState && { hint: slowDoneState.hintVisible }));

    // (4) 半截保留：流式中途断流 → 已渲染部分留在 DOM（灰化、可复制）+ 错误条 + 重试
    const abortExpected = '[译]' + ABORT_TEXT;
    await installStreamProbe();
    const abortStarted = await startStreamTranslation(ABORT_TEXT, abortExpected);
    check('半截保留用例已启动', abortStarted === 'started', String(abortStarted));
    const partialState = await waitPopup((s) => s.exists && s.barVisible, 10000);
    check('断流后结果区保留已渲染半截（非空且是完整译文的前缀，未清屏）',
      !!partialState && partialState.text.length > 0 &&
        partialState.text.length < abortExpected.length &&
        abortExpected.startsWith(partialState.text),
      JSON.stringify(partialState && { len: partialState.text.length, expectedLen: abortExpected.length }));
    check('半截译文灰化（is-partial）且仍可选中复制（同一文本节点）',
      !!partialState && partialState.partial === true,
      JSON.stringify(partialState && { partial: partialState.partial }));
    check('半截下方出现错误条与「重试」按钮',
      !!partialState && partialState.retryLabel === '重试' && partialState.barText.length > 0,
      JSON.stringify(partialState && { retry: partialState.retryLabel, bar: partialState.barText }));
    check('断流来自真实的分片中途断开（mock 按 stream:true 喂过增量后掐断连接）',
      (lastRequestFor(ABORT_TEXT) || {}).stream === true,
      JSON.stringify(lastRequestFor(ABORT_TEXT)));

    // 半截不得写缓存：内存 LRU 与持久层都不能有这条
    // 用一个新的 CacheContext 实例读缓存：它的语言/引擎维度与内容脚本同源（订阅 storage），
    // 不依赖在测试里手写引擎标识（模型/端点摘要一变就会误判）
    const readCacheViaContext = (text) => evalJson(`(function(){
      var probe = CacheContext.create();
      probe.bind(chrome.storage.sync);
      return new Promise(function(resolve){
        setTimeout(function(){
          var hit = probe.getCache(${JSON.stringify(text)});
          resolve(JSON.stringify({ hit: (hit === undefined || hit === null) ? null : String(hit) }));
        }, 400);
      });
    })()`);
    const cacheAfterFail = await readCacheViaContext(ABORT_TEXT);
    check('半截不写缓存：内存缓存没有这条记录',
      !!cacheAfterFail && cacheAfterFail.hit === null,
      JSON.stringify(cacheAfterFail));
    await sleep(700); // 持久层写入有 500ms 防抖：等窗口过去再确认「确实没写」
    const storedAfterFail = await evalJson(`chrome.storage.local.get('translation_cache_v1').then(function(r){
      var mirror = (r && r.translation_cache_v1) || {};
      var values = Object.keys(mirror).map(function(k){ return String(mirror[k]); });
      var keys = Object.keys(mirror);
      var partial = ${JSON.stringify(partialState ? partialState.text : '')};
      return JSON.stringify({
        count: values.length,
        hasPartial: values.indexOf(partial) !== -1,
        hasEntry: keys.some(function(k){ return k.slice(-${ABORT_TEXT.length + 1}) === '|' + ${JSON.stringify(ABORT_TEXT)}; }),
      });
    })`);
    check('半截不写缓存：持久层也没有这条记录',
      !!storedAfterFail && storedAfterFail.hasPartial === false && storedAfterFail.hasEntry === false,
      JSON.stringify(storedAfterFail));

    // 重试：一次点击在原窗口重新开始，新请求返回完整译文并覆盖渲染
    const retryClicked = await evalInWorld(`(function(){
      var btn = document.querySelector('#translator-errorbar button');
      if (!btn) return 'NO_BUTTON';
      btn.click();
      return 'clicked';
    })()`);
    check('点「重试」在原窗口重新开始', retryClicked === 'clicked', String(retryClicked));
    const retriedProbe = await waitStreamComplete(12000);
    check('重试发出一次新请求并继续在原窗口渲染为完整译文',
      !!retriedProbe && retriedProbe.finalText === abortExpected && requestsFor(ABORT_TEXT).length === 2,
      JSON.stringify({
        final: String(retriedProbe && retriedProbe.finalText).slice(0, 80),
        requests: requestsFor(ABORT_TEXT).length,
      }));
    const retriedState = await waitPopup((s) => s.exists && s.barVisible === false, 3000);
    check('重试成功后错误条与灰化态被清除',
      !!retriedState && retriedState.barVisible === false && retriedState.partial === false,
      JSON.stringify(retriedState && { bar: retriedState.barVisible, partial: retriedState.partial }));
    // 持久层断言（引擎标识无关）：按缓存键后缀找到这条文本的条目，值必须是完整译文。
    // 内存 LRU 可能被并发的持久层回声清理（缓存模块既有行为），所以以落盘结果为准。
    await sleep(900);
    const storedAfterRetry = await evalJson(`chrome.storage.local.get('translation_cache_v1').then(function(r){
      var mirror = (r && r.translation_cache_v1) || {};
      var suffix = '|' + ${JSON.stringify(ABORT_TEXT)};
      var key = Object.keys(mirror).find(function(k){ return k.slice(-suffix.length) === suffix; });
      return JSON.stringify({ found: !!key, value: key ? String(mirror[key]) : null });
    })`);
    check('重试成功后完整译文正常写缓存（半截没写、完整写了）',
      !!storedAfterRetry && storedAfterRetry.found === true && storedAfterRetry.value === abortExpected,
      JSON.stringify(storedAfterRetry && { found: storedAfterRetry.found, value: String(storedAfterRetry.value).slice(0, 80) }));

    // (5) 声明流式但解析为空：沿用既有错误文案（不静默、不显示光标）
    await installStreamProbe();
    const emptyStarted = await startStreamTranslation(EMPTY_SSE_TEXT, '[译]' + EMPTY_SSE_TEXT);
    check('空流用例已启动', emptyStarted === 'started', String(emptyStarted));
    const emptyState = await waitPopup((s) => s.exists && s.text.indexOf('流式响应为空') !== -1, 10000);
    check('声明流式但解析为空：报既有错误文案',
      !!emptyState && emptyState.text.indexOf('流式响应为空') !== -1,
      JSON.stringify(emptyState && { text: String(emptyState.text).slice(0, 120) }));

    // (6) 「流式输出」开关关闭：请求非流式、UI 一次性渲染（旧路径）
    const setStreamOutput = (value) => evalInWorld(
      `chrome.storage.sync.set({ streamOutput: ${value} }).then(function(){ return 'ok'; })`
    );
    check('关闭「流式输出」开关（写入 storage）', (await setStreamOutput(false)) === 'ok');
    await sleep(600); // 等内容脚本的 storage.onChanged 生效
    const offRequestsBefore = requestsFor(STREAM_TEXT).length;
    await installStreamProbe();
    const offStarted = await startStreamTranslation(STREAM_TEXT, STREAM_EXPECTED);
    check('开关关闭用例已启动', offStarted === 'started', String(offStarted));
    const offProbe = await waitStreamComplete(10000);
    check('开关关闭：请求不带 stream:true（后台按非流式发起）',
      requestsFor(STREAM_TEXT).length === offRequestsBefore + 1 &&
        (lastRequestFor(STREAM_TEXT) || {}).stream === false,
      JSON.stringify(lastRequestFor(STREAM_TEXT)));
    check('开关关闭：结果仍正常产出，且一次性渲染（无增量、无光标）',
      !!offProbe && offProbe.finalText === STREAM_EXPECTED && offProbe.updates === 1 && offProbe.sawCursor === false,
      JSON.stringify(offProbe && { updates: offProbe.updates, cursor: offProbe.sawCursor }));
    const offState = await readPopupState();
    check('开关关闭：不出现错误条', !!offState && offState.barVisible === false,
      JSON.stringify(offState && { bar: offState.barVisible }));
    check('恢复「流式输出」开关', (await setStreamOutput(true)) === 'ok');
    await sleep(400);

    // (7) 减少动效：流式光标动画关闭（真实浏览器计算样式）
    const measureCursorAnimation = async () => evalInWorld(`(function(){
      var el = document.querySelector('#ai-translator-popup .translated-text');
      if (!el) return 'NO_POPUP';
      var old = el.querySelector('.translator-cursor');
      if (old) old.remove();
      el.insertAdjacentHTML('beforeend', '<span class="translator-cursor" aria-hidden="true"></span>');
      var cursor = el.querySelector('.translator-cursor');
      return getComputedStyle(cursor).animationName;
    })()`);
    const normalCursorAnim = await measureCursorAnimation();
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, pageSession);
    const reducedCursorAnim = await measureCursorAnimation();
    await cdp.send('Emulation.setEmulatedMedia', { features: [] }, pageSession);
    check('流式光标默认为闪烁动画',
      typeof normalCursorAnim === 'string' && normalCursorAnim.indexOf('translator-cursor-blink') !== -1,
      String(normalCursorAnim));
    check('prefers-reduced-motion 下流式光标动画关闭',
      reducedCursorAnim === 'none', String(reducedCursorAnim));

    // (8) 弹窗关闭 → 后台中止在途请求（mock 观测到连接被提前关闭）
    const closesBefore = fixtureState.earlyCloses;
    await installStreamProbe();
    const closeStarted = await startStreamTranslation(CLOSE_TEXT, '[译]' + CLOSE_TEXT);
    check('中止用例已启动', closeStarted === 'started', String(closeStarted));
    await waitPopup((s) => s.exists && s.text.length > 0 && s.text.indexOf('正在翻译') === -1, 6000);
    const escSent = await evalInWorld(
      `(function(){ document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 'esc'; })()`
    );
    check('弹出关闭事件已派发（Esc）', escSent === 'esc', String(escSent));
    let closedAfter = closesBefore;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if (fixtureState.earlyCloses > closesBefore) {
        closedAfter = fixtureState.earlyCloses;
        break;
      }
    }
    check('弹窗关闭 → 后台中止在途请求（mock 端点观测到连接提前关闭）',
      closedAfter > closesBefore, `earlyCloses ${closesBefore} → ${closedAfter}`);
    const closedPopup = await readPopupState();
    check('弹窗关闭后结果区不再存在（迟到的增量不得写回 UI）',
      !!closedPopup && closedPopup.exists === false,
      JSON.stringify(closedPopup));

    // ==================== 4.0.4) 预取：图标出现即预取，点击即秒出（ticket #77） ====================
    // 唯一能证明「预取命中不再发第二次网络请求」的接缝：真实 Chrome + 夹具请求计数。
    // 断言链：选中 → 图标出现 → 恰好 1 次预取请求（此时没有弹窗/错误条/提示）→
    // 点击 → 同一次页面求值内出现完整译文（无 loading 阶段）→ 请求数仍然是 1。
    // 真实用户手势：合成 MouseEvent 的 isTrusted 恒为 false（页面脚本可伪造），
    // content.js 只响应可信 mouseup（审计 P1 加固），所以这里用 CDP 派发真事件。
    // 只发 mouseReleased 不碰选区：实测（Chrome headless）程序化选区会保留。
    const dispatchTrustedMouseUp = (x, y) => cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1
    }, pageSession);

    const selectTextInPage = (elementId) => evalJson(`(function(){
      var el = document.getElementById(${JSON.stringify(elementId)});
      if (!el) return JSON.stringify({ ok: false, reason: 'NO_ELEMENT' });
      var range = document.createRange();
      range.selectNodeContents(el);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      var rect = el.getBoundingClientRect();
      return JSON.stringify({
        ok: true,
        x: Math.round(rect.left + 8),
        y: Math.round(rect.bottom - 4)
      });
    })()`);

    const waitSelectionIcon = async (maxMs) => {
      const startedAt = Date.now();
      while (Date.now() - startedAt < maxMs) {
        if (await evalInWorld(`!!document.querySelector('.ai-translator-selection-icon')`) === true) {
          return Math.round(Date.now() - startedAt);
        }
        await sleep(25);
      }
      return -1;
    };

    const selectAndShowIcon = async (elementId) => {
      const selected = await selectTextInPage(elementId);
      if (!selected || selected.ok !== true) {
        return JSON.stringify(selected || { ok: false, reason: 'NO_ELEMENT' });
      }
      await dispatchTrustedMouseUp(selected.x, selected.y);
      const iconMs = await waitSelectionIcon(4000);
      return JSON.stringify(iconMs >= 0 ? { ok: true, iconMs } : { ok: false, reason: 'NO_ICON' });
    };

    const pressEscape = () => evalInWorld(
      `(function(){ document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 'esc'; })()`
    );

    /** 点击选区图标并在**同一次页面求值**里读弹窗：证明没有 loading 阶段 */
    const clickIconAndReadPopup = () => evalJson(`(function(){
      var icon = document.querySelector('.ai-translator-selection-icon');
      if (!icon) return JSON.stringify({ ok: false, reason: 'NO_ICON' });
      var startedAt = performance.now();
      icon.click();
      var elapsed = performance.now() - startedAt;
      var popup = document.getElementById('ai-translator-popup');
      var textEl = popup ? popup.querySelector('.translated-text') : null;
      var bar = popup ? popup.querySelector('.translator-errorbar') : null;
      return JSON.stringify({
        ok: true,
        elapsed: Math.round(elapsed),
        text: textEl ? (textEl.textContent || '') : '',
        loadingDots: !!(popup && popup.querySelector('.translator-dots')),
        loadingLabel: !!(popup && popup.querySelector('.translator-loading')),
        barVisible: !!bar && !bar.hidden,
        iconLeft: !!document.querySelector('.ai-translator-selection-icon')
      });
    })()`);

    const waitRequestCount = async (text, target, maxMs) => {
      const startedAt = Date.now();
      let count = requestsFor(text).length;
      while (Date.now() - startedAt < maxMs) {
        count = requestsFor(text).length;
        if (count >= target) return count;
        await sleep(100);
      }
      return count;
    };

    // (9.0) 安全加固：合成 mouseup（isTrusted=false）不得触发图标/预取。
    // 页面脚本可以用「程序化选区 + document.dispatchEvent(new MouseEvent('mouseup'))」
    // 在用户没点的情况下烧掉一次 ≤100 码点的外发；这里用真实浏览器证明它被拦下，
    // 随后同一次选中仍能被可信手势正常触发（下面 9.1 走 CDP 真事件）。
    const syntheticMouseUp = await evalJson(`(function(){
      var el = document.getElementById('prefetch-target');
      if (!el) return JSON.stringify({ ok: false, reason: 'NO_ELEMENT' });
      var range = document.createRange();
      range.selectNodeContents(el);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      var rect = el.getBoundingClientRect();
      var evt = new MouseEvent('mouseup', {
        bubbles: true, cancelable: true,
        clientX: Math.round(rect.left + 8), clientY: Math.round(rect.bottom - 4)
      });
      document.dispatchEvent(evt);
      return JSON.stringify({ ok: true, trusted: evt.isTrusted });
    })()`);
    check('合成事件守卫：派发的 mouseup 确实是 isTrusted=false（用例有效）',
      !!syntheticMouseUp && syntheticMouseUp.ok === true && syntheticMouseUp.trusted === false,
      JSON.stringify(syntheticMouseUp));
    await sleep(900); // 跨过 200ms 防抖 + 发请求窗口
    const syntheticAfter = await evalJson(`(function(){
      return JSON.stringify({
        icon: !!document.querySelector('.ai-translator-selection-icon'),
        popup: !!document.getElementById('ai-translator-popup')
      });
    })()`);
    check('合成 mouseup 不出现翻译图标、不打开弹窗',
      !!syntheticAfter && syntheticAfter.icon === false && syntheticAfter.popup === false,
      JSON.stringify(syntheticAfter));
    check('合成 mouseup 不产生预取外发（合成事件没有消耗用户配额）',
      requestsFor(PREFETCH_TEXT).length === 0,
      `requests=${requestsFor(PREFETCH_TEXT).length}`);

    // (9.1) 短文本：图标出现即预取，用户还没点就已经发出 1 次请求
    const prefetchIcon = JSON.parse(await selectAndShowIcon('prefetch-target'));
    check('预取：选中短文本后出现翻译图标', !!prefetchIcon && prefetchIcon.ok === true,
      JSON.stringify(prefetchIcon));
    const prefetchBeforeClick = await waitRequestCount(PREFETCH_TEXT, 1, 8000);
    check('预取：用户还没点，图标出现即发出 1 次预取请求',
      prefetchBeforeClick === 1, `requests=${prefetchBeforeClick}`);
    const quietState = await evalJson(`(function(){
      var popup = document.getElementById('ai-translator-popup');
      var bar = popup ? popup.querySelector('.translator-errorbar') : null;
      return JSON.stringify({
        popup: !!popup,
        barVisible: !!bar && !bar.hidden,
        toast: !!document.getElementById('ai-translate-toast'),
        icon: !!document.querySelector('.ai-translator-selection-icon')
      });
    })()`);
    check('预取：预取期间不打开弹窗、不弹提示、无错误条（图标仍在）',
      !!quietState && quietState.popup === false && quietState.toast === false &&
        quietState.barVisible === false && quietState.icon === true,
      JSON.stringify(quietState));

    // (9.2) 点击即秒出：同一次页面求值里已经有完整译文，没有 loading 阶段
    const prefetchClick = await clickIconAndReadPopup();
    check('预取命中：点击后结果立即出现（同一次求值内已是完整译文，无 loading 阶段）',
      !!prefetchClick && prefetchClick.ok === true &&
        prefetchClick.text === PREFETCH_EXPECTED &&
        prefetchClick.loadingDots === false && prefetchClick.loadingLabel === false &&
        prefetchClick.barVisible === false && prefetchClick.iconLeft === false,
      JSON.stringify(prefetchClick && {
        text: String(prefetchClick.text).slice(0, 80),
        elapsed: prefetchClick.elapsed,
        dots: prefetchClick.loadingDots
      }));
    console.log(`  · 预取点击耗时：${prefetchClick && prefetchClick.elapsed}ms（同一次求值内出结果）`);

    // (9.3) 关键的「不重复发请求」：预取 1 次 + 点击 0 次 = 合计 1 次
    await sleep(700);
    check('预取 + 点击合计只产生 1 次网络请求（点击命中预取结果，未重复外发）',
      requestsFor(PREFETCH_TEXT).length === 1,
      `requests=${requestsFor(PREFETCH_TEXT).length}`);

    // (9.4) 命中后提升为正式缓存条目（点击前只在内存，点击后落盘）
    await sleep(400);
    const prefetchStored = await evalJson(`chrome.storage.local.get('translation_cache_v1').then(function(r){
      var mirror = (r && r.translation_cache_v1) || {};
      var suffix = '|' + ${JSON.stringify(PREFETCH_TEXT)};
      var key = Object.keys(mirror).find(function(k){ return k.slice(-suffix.length) === suffix; });
      return JSON.stringify({ found: !!key, value: key ? String(mirror[key]) : null });
    })`);
    check('预取命中后被提升为正式缓存条目（点击后落盘）',
      !!prefetchStored && prefetchStored.found === true && prefetchStored.value === PREFETCH_EXPECTED,
      JSON.stringify(prefetchStored && { found: prefetchStored.found,
        value: String(prefetchStored.value).slice(0, 60) }));
    await pressEscape();
    await sleep(300);

    // (9.5) 门槛：超过 100 码点不预取；点击后按常规请求走一次并正常出译文
    const longIcon = JSON.parse(await selectAndShowIcon('prefetch-long'));
    check('预取门槛：长文本的图标照常出现', !!longIcon && longIcon.ok === true, JSON.stringify(longIcon));
    await sleep(1200); // 留出发请求的窗口：预取若发生，这里必然能观察到
    check('预取门槛：超过 100 码点的文本不产生预取请求',
      requestsFor(PREFETCH_LONG_TEXT).length === 0,
      `requests=${requestsFor(PREFETCH_LONG_TEXT).length}`);
    const longClick = await clickIconAndReadPopup();
    check('预取门槛：超长文本点击后按常规请求开始翻译（走了 loading 态）',
      !!longClick && longClick.ok === true && longClick.loadingDots === true,
      JSON.stringify(longClick && { dots: longClick.loadingDots, text: String(longClick.text).slice(0, 60) }));
    const longDone = await waitPopup((s) => s.text === '[译]' + PREFETCH_LONG_TEXT, 8000);
    check('预取门槛：超长文本点击后正常产出完整译文',
      !!longDone && longDone.text === '[译]' + PREFETCH_LONG_TEXT,
      String(longDone && longDone.text).slice(0, 120));
    check('预取门槛：超长文本的请求次数与未做预取时一致（点击恰好 1 次）',
      requestsFor(PREFETCH_LONG_TEXT).length === 1,
      `requests=${requestsFor(PREFETCH_LONG_TEXT).length}`);
    await pressEscape();
    await sleep(300);

    // (9.6) 预取失败完全静默；随后点击走正常流程并正常报错
    const failIcon = JSON.parse(await selectAndShowIcon('prefetch-fail'));
    check('预取失败：图标照常出现', !!failIcon && failIcon.ok === true, JSON.stringify(failIcon));
    const failRequested = await waitRequestCount(PREFETCH_FAIL_TEXT, 1, 8000);
    check('预取失败：预取请求确实发出过（用例有效，mock 对其返回 400）',
      failRequested >= 1, `requests=${failRequested}`);
    await sleep(1200); // 等失败结算：这段窗口里不该出现任何提示
    const failQuiet = await evalJson(`(function(){
      var popup = document.getElementById('ai-translator-popup');
      var bar = popup ? popup.querySelector('.translator-errorbar') : null;
      var textEl = popup ? popup.querySelector('.translated-text') : null;
      return JSON.stringify({
        popup: !!popup,
        barVisible: !!bar && !bar.hidden,
        text: textEl ? (textEl.textContent || '') : '',
        toast: !!document.getElementById('ai-translate-toast'),
        icon: !!document.querySelector('.ai-translator-selection-icon')
      });
    })()`);
    check('预取失败完全静默：不弹窗、无错误条、无 toast（图标仍在等待点击）',
      !!failQuiet && failQuiet.popup === false && failQuiet.barVisible === false &&
        failQuiet.toast === false && failQuiet.icon === true,
      JSON.stringify(failQuiet));
    const failClick = await clickIconAndReadPopup();
    const failPopup = await waitPopup((s) => s.exists && s.text.indexOf('❌') !== -1, 10000);
    check('预取失败后点击仍走正常流程并正常报错（用户主动请求才有错误提示）',
      !!failClick && failClick.ok === true && !!failPopup &&
        failPopup.text.indexOf('❌') !== -1 && failPopup.barVisible === false,
      JSON.stringify(failPopup && { text: String(failPopup.text).slice(0, 100) }));
    await pressEscape();
    await sleep(300);
    // 清掉失败标记段落：后面的「整页翻译」不该再去请求它（否则会插出错误块）
    await evalInWorld(`(function(){
      var el = document.getElementById('prefetch-fail');
      if (el) el.remove();
      return 'removed';
    })()`);

    // (9.7) 被新的选中取代：旧预取被真正中止（mock 观测到连接提前关闭），且完全静默
    const cancelIcon = JSON.parse(await selectAndShowIcon('prefetch-cancel'));
    check('预取取消：第一段选中出现图标', !!cancelIcon && cancelIcon.ok === true, JSON.stringify(cancelIcon));
    const cancelRequests = await waitRequestCount(PREFETCH_CANCEL_TEXT, 1, 8000);
    check('预取取消：第一段选中已发出预取请求（慢速流，给取消留出窗口）',
      cancelRequests === 1, `requests=${cancelRequests}`);
    await sleep(600); // 让慢速 SSE 真的开始吐分片，此时取消才有可观测的「连接提前关闭」
    const cancelReselect = JSON.parse(await selectAndShowIcon('prefetch-target'));
    check('预取取消：新的选中出现图标（旧预取被取代）',
      !!cancelReselect && cancelReselect.ok === true, JSON.stringify(cancelReselect));
    let cancelRecord = null;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      cancelRecord = fixtureState.requests.filter((r) => r.text === PREFETCH_CANCEL_TEXT)[0] || null;
      if (cancelRecord && cancelRecord.earlyClose) break;
    }
    check('预取被新的选中取代：旧请求被真正中止（mock 观测到连接提前关闭，未白烧配额）',
      !!cancelRecord && cancelRecord.earlyClose === true, JSON.stringify(cancelRecord));
    const cancelQuiet = await evalJson(`(function(){
      var popup = document.getElementById('ai-translator-popup');
      var bar = popup ? popup.querySelector('.translator-errorbar') : null;
      return JSON.stringify({
        popup: !!popup,
        barVisible: !!bar && !bar.hidden,
        toast: !!document.getElementById('ai-translate-toast')
      });
    })()`);
    check('预取取消完全静默：不弹窗、无错误条、无 toast',
      !!cancelQuiet && cancelQuiet.popup === false && cancelQuiet.barVisible === false &&
        cancelQuiet.toast === false,
      JSON.stringify(cancelQuiet));
    await pressEscape();
    await sleep(300);
    // 清掉慢速标记段落：后面的「整页翻译」不该再触发一条 9 秒的慢速请求
    await evalInWorld(`(function(){
      var el = document.getElementById('prefetch-cancel');
      if (el) el.remove();
      return 'removed';
    })()`);

    // (9.8) 关闭「预翻译」开关：图标出现不再预取，点击行为与改动前一致
    const setPrefetchTranslation = (value) => evalInWorld(
      `chrome.storage.sync.set({ prefetchTranslation: ${value} }).then(function(){ return 'ok'; })`
    );
    check('关闭「预翻译」开关（写入 storage）', (await setPrefetchTranslation(false)) === 'ok');
    await sleep(600); // 等内容脚本的 storage.onChanged 生效
    const offIcon = JSON.parse(await selectAndShowIcon('prefetch-off'));
    check('预翻译开关关闭：图标照常出现', !!offIcon && offIcon.ok === true, JSON.stringify(offIcon));
    await sleep(1200); // 留出发请求的窗口：关了开关就不该有预取
    check('预翻译开关关闭：图标出现不再发起预取',
      requestsFor(PREFETCH_OFF_TEXT).length === 0,
      `requests=${requestsFor(PREFETCH_OFF_TEXT).length}`);
    const offClick = await clickIconAndReadPopup();
    const offDone = await waitPopup((s) => s.text === '[译]' + PREFETCH_OFF_TEXT, 8000);
    check('预翻译开关关闭：点击后按常规请求开始翻译并正常出译文',
      !!offClick && offClick.ok === true && offClick.loadingDots === true && !!offDone &&
        offDone.text === '[译]' + PREFETCH_OFF_TEXT,
      JSON.stringify(offClick && { dots: offClick.loadingDots, text: String(offDone && offDone.text).slice(0, 80) }));
    check('预翻译开关关闭：点击恰好 1 次网络请求（与改动前一致）',
      requestsFor(PREFETCH_OFF_TEXT).length === 1,
      `requests=${requestsFor(PREFETCH_OFF_TEXT).length}`);
    check('恢复「预翻译」开关', (await setPrefetchTranslation(true)) === 'ok');
    await pressEscape();
    await sleep(300);
    await evalInWorld(`(function(){
      var el = document.getElementById('prefetch-off');
      if (el) el.remove();
      return 'removed';
    })()`);

    // (9.9) 预取还在途中就被点击：同键在途去重必须让点击复用那一次请求（不重发）
    const inflightIcon = JSON.parse(await selectAndShowIcon('prefetch-inflight'));
    check('预取在途：图标照常出现', !!inflightIcon && inflightIcon.ok === true, JSON.stringify(inflightIcon));
    const inflightRequested = await waitRequestCount(PREFETCH_INFLIGHT_TEXT, 1, 8000);
    check('预取在途：预取请求已发出且 mock 尚未返回（延迟 2s 制造窗口）',
      inflightRequested === 1, `requests=${inflightRequested}`);
    const inflightClick = await clickIconAndReadPopup();
    check('预取在途：点击后先进入进行中（结果还没回来，不是缓存命中）',
      !!inflightClick && inflightClick.ok === true && inflightClick.loadingDots === true &&
        inflightClick.barVisible === false,
      JSON.stringify(inflightClick && { dots: inflightClick.loadingDots, text: String(inflightClick.text).slice(0, 60) }));
    const inflightDone = await waitPopup((s) => s.text === '[译]' + PREFETCH_INFLIGHT_TEXT, 10000);
    check('预取在途：点击后正常拿到译文（来自同一次在途请求）',
      !!inflightDone && inflightDone.text === '[译]' + PREFETCH_INFLIGHT_TEXT,
      String(inflightDone && inflightDone.text).slice(0, 120));
    check('预取在途：点击没有产生第二次网络请求（同键在途去重生效）',
      requestsFor(PREFETCH_INFLIGHT_TEXT).length === 1,
      `requests=${requestsFor(PREFETCH_INFLIGHT_TEXT).length}`);
    await pressEscape();
    await sleep(300);
    await evalInWorld(`(function(){
      var el = document.getElementById('prefetch-inflight');
      if (el) el.remove();
      return 'removed';
    })()`);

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

    // issue #99：废除「绝对/固定定位 + 小尺寸一律当 tooltip」的几何一刀切，普通小卡片必须可翻译；
    // 真正的 tooltip 靠 role/aria/类名语义排除（#tip 已改用 role=tooltip）。
    const absShortRaw = await evalInWorld(`(function(){
      var el = document.getElementById('abs-short');
      var next = el && el.nextElementSibling;
      return JSON.stringify({
        translated: !!(next && next.classList.contains('ai-translation')),
        text: next ? String(next.textContent || '') : ''
      });
    })()`);
    let absShort = null;
    try { absShort = JSON.parse(absShortRaw); } catch { /* ignore */ }
    check('整页翻译：小尺寸绝对定位普通卡片仍翻译（废除几何一刀切误杀）',
      !!absShort && absShort.translated === true &&
        absShort.text.includes('[译]' + ABS_SHORT_TEXT),
      JSON.stringify(absShort));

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

    // ==================== 4.3) 选段模式预取（ticket #78） ====================
    // 唯一能证明「进入模式不点也发预取、点中后不再发第二次请求」的接缝：
    // 真实 Chrome + 夹具请求计数 + 同一次页面求值内读 DOM（没有等待态）。
    //
    // 先关掉主夹具页：预取产物只在**本页**内存 LRU 里，而缓存模块把「持久层被外部改写」
    // 视为失效（清空本页 LRU + 用本页镜像改写持久层）。主夹具页此时还持有整页翻译的镜像，
    // 它延迟落盘的一次回写足以在「预取 → 点击」之间抹掉预取结果（实测复现），
    // 让断言变成在测另一条路径。后续段落都不再使用主夹具页，所以这里直接关掉它。
    await cdp.send('Target.closeTarget', { targetId: pageTarget.result.targetId });
    await sleep(400);

    const attachSwSession = async () => {
      const targets = await cdp.send('Target.getTargets');
      const swTarget = (targets.result?.targetInfos || []).find(
        (t) => t.type === 'service_worker' && String(t.url || '').includes(extId)
      );
      if (!swTarget) return null;
      const attached = await cdp.send('Target.attachToTarget', { targetId: swTarget.targetId, flatten: true });
      return attached.result?.sessionId || null;
    };

    /** 打开一个夹具页，并等 page-translate 注入完成（隔离世界里的加载标志） */
    const openPickerPage = async (pathname, viewport) => {
      const target = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const targetId = target.result.targetId;
      const sessionId = (await cdp.send('Target.attachToTarget', { targetId, flatten: true })).result.sessionId;
      if (viewport) {
        // 部分夹具（GitHub README 表格 / 长页 / SPA）需要更高视口，保证断言点都在可视区域内
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false,
        }, sessionId);
      }
      const created = [];
      const previousOnEvent = cdp.onEvent;
      cdp.onEvent = (msg) => {
        if (msg.sessionId === sessionId && msg.method === 'Runtime.executionContextCreated') {
          created.push(msg.params.context);
        }
      };
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${FIXTURE_PORT}${pathname}` }, sessionId);
      let injected = false;
      let worldCtx = null;
      for (let i = 0; i < 60; i++) {
        await sleep(150);
        worldCtx = created.filter((c) => String(c.origin ?? '').includes(extId)).pop() || null;
        if (!worldCtx) continue;
        const res = await cdp.send('Runtime.evaluate', {
          expression: 'window.aiPageTranslateLoaded === true',
          returnByValue: true,
          contextId: worldCtx.id,
        }, sessionId);
        if (res.result?.result?.value === true) {
          injected = true;
          break;
        }
      }
      cdp.onEvent = previousOnEvent;
      const evalInPage = async (expression) => {
        const res = await cdp.send('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        }, sessionId);
        if (res.result?.exceptionDetails) {
          return `EXCEPTION: ${res.result.exceptionDetails.exception?.description?.slice(0, 200)}`;
        }
        return res.result?.result?.value;
      };
      const evalInWorldOfPage = async (expression) => {
        if (!worldCtx) return 'NO_WORLD';
        const res = await cdp.send('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
          contextId: worldCtx.id,
        }, sessionId);
        if (res.result?.exceptionDetails) {
          return `EXCEPTION: ${res.result.exceptionDetails.exception?.description?.slice(0, 300)}`;
        }
        return res.result?.result?.value;
      };
      return { targetId, sessionId, evalInPage, evalInWorldOfPage, injected };
    };

    /** 用后台的 tabs.sendMessage 进入选段模式（等价右键菜单「选区翻译」） */
    const enterPickerOn = async (pathname, swSession) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `chrome.tabs.query({}, function (tabs) {
          var t = tabs.find(function (x) {
            var u = String(x.url || '').split('?')[0];
            return u.endsWith(${JSON.stringify(pathname)});
          });
          if (!t) return;
          chrome.tabs.sendMessage(t.id, { action: 'trigger-page-translate' }, function () {});
        }); 'sent'`,
        returnByValue: true,
      }, swSession);
      return res.result?.result?.value;
    };

    const waitRequestFinished = async (text, maxMs) => {
      const startedAt = Date.now();
      while (Date.now() - startedAt < maxMs) {
        if (requestsFor(text).some((r) => r.finished === true)) return true;
        await sleep(80);
      }
      return false;
    };

    const swSessionForPicker = await attachSwSession();
    check('选段模式预取：找到后台 service worker', !!swSessionForPicker, String(swSessionForPicker));

    // (10.1) 进入选段模式 → 不发点击就预取首屏内 ≤3 个短块
    const pickerPage = await openPickerPage('/picker');
    check('选段模式预取：夹具页已加载且 page-translate 已注入',
      pickerPage.injected === true, String(pickerPage.injected));
    const pickerTrigger = await enterPickerOn('/picker', swSessionForPicker);
    check('选段模式预取：已触发进入选段模式', pickerTrigger === 'sent', String(pickerTrigger));
    let pickerOverlayShown = false;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if ((await pickerPage.evalInPage(`!!document.querySelector('.ai-picker-overlay')`)) === true) {
        pickerOverlayShown = true;
        break;
      }
    }
    check('选段模式预取：选段模式已生效（覆盖层存在）', pickerOverlayShown === true, String(pickerOverlayShown));
    const pickerTexts = [PICKER_SHORT_A, PICKER_SHORT_B, PICKER_SHORT_C];
    let pickerReqCount = 0;
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      pickerReqCount = pickerTexts.reduce((sum, t) => sum + requestsFor(t).length, 0);
      if (pickerReqCount >= 3) break;
    }
    check('选段模式预取：进入模式后不点击就发出 3 条预取请求（首屏内的短块）',
      pickerReqCount === 3, `requests=${pickerReqCount}`);
    check('选段模式预取：首屏之外的块不被预取',
      requestsFor(PICKER_FAR_TEXT).length === 0, `requests=${requestsFor(PICKER_FAR_TEXT).length}`);
    check('选段模式预取：超过 100 码点的块不被预取',
      requestsFor(PICKER_LONG_TEXT).length === 0, `requests=${requestsFor(PICKER_LONG_TEXT).length}`);
    let pickerFinished = true;
    for (const text of pickerTexts) {
      if (!(await waitRequestFinished(text, 8000))) pickerFinished = false;
    }
    check('选段模式预取：三条预取结果都已返回（给「点击秒出」一个确定的前提）',
      pickerFinished === true, String(pickerFinished));
    await sleep(300);

    // (10.2) 点击命中预取结果：同一次求值内已是完整译文，且请求数不增加
    const pickerClickRaw = await pickerPage.evalInPage(`(function(){
      var el = document.getElementById('pk-b');
      if (!el) return JSON.stringify({ ok: false, reason: 'NO_BLOCK' });
      var r = el.getBoundingClientRect();
      var x = Math.round(r.left + 16), y = Math.round(r.top + r.height / 2);
      var startedAt = performance.now();
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      var elapsed = performance.now() - startedAt;
      var next = el.nextElementSibling;
      return JSON.stringify({
        ok: true,
        elapsed: Math.round(elapsed),
        inserted: !!(next && next.classList.contains('ai-translation')),
        text: next ? String(next.textContent || '') : '',
        pending: el.getAttribute('data-ai-translated'),
        translations: document.querySelectorAll('.ai-translation').length
      });
    })()`);
    const pickerClick = typeof pickerClickRaw === 'string' && pickerClickRaw.startsWith('{')
      ? JSON.parse(pickerClickRaw) : null;
    check('选段模式预取：点击命中后译文立即插入（同一次求值内已是完整译文，无等待态）',
      !!pickerClick && pickerClick.ok === true && pickerClick.inserted === true &&
        String(pickerClick.text).includes('[译]' + PICKER_SHORT_B) &&
        pickerClick.pending === 'true',
      JSON.stringify(pickerClick && {
        inserted: pickerClick.inserted,
        elapsed: pickerClick.elapsed,
        text: String(pickerClick.text).slice(0, 80),
        pending: pickerClick.pending,
      }));
    console.log(`  · 选区模式预取点击耗时：${pickerClick && pickerClick.elapsed}ms（同一次求值内出结果）`);
    await sleep(800);
    check('选段模式预取：点击命中不再发第二次请求（该文本请求总数仍为 1）',
      requestsFor(PICKER_SHORT_B).length === 1, `requests=${requestsFor(PICKER_SHORT_B).length}`);
    check('选段模式预取：点一块不影响其它预取（每条仍恰好 1 次请求）',
      pickerTexts.every((t) => requestsFor(t).length === 1),
      JSON.stringify(pickerTexts.map((t) => requestsFor(t).length)));
    // 命中后提升为正式条目（落盘）：写入有 500ms 防抖，轮询等它落地
    let pickerStored = null;
    for (let i = 0; i < 40; i++) {
      pickerStored = await pickerPage.evalInWorldOfPage(`chrome.storage.local.get('translation_cache_v1').then(function(r){
        var mirror = (r && r.translation_cache_v1) || {};
        var suffix = '|' + ${JSON.stringify(PICKER_SHORT_B)};
        var key = Object.keys(mirror).find(function(k){ return k.slice(-suffix.length) === suffix; });
        return JSON.stringify({ found: !!key, value: key ? String(mirror[key]) : null });
      })`);
      if (typeof pickerStored === 'string' && pickerStored.startsWith('{')) {
        pickerStored = JSON.parse(pickerStored);
        if (pickerStored.found) break;
      } else {
        pickerStored = null;
      }
      await sleep(150);
    }
    check('选段模式预取：命中后被提升为正式缓存条目（点击后落盘）',
      !!pickerStored && pickerStored.found === true &&
        pickerStored.value === '[译]' + PICKER_SHORT_B,
      JSON.stringify(pickerStored && { found: pickerStored.found,
        value: String(pickerStored.value).slice(0, 60) }));
    await cdp.send('Target.closeTarget', { targetId: pickerPage.targetId });

    // (10.3) Esc 退出选段模式：在途预取被真正中止（mock 观测到连接提前关闭），排队的不再发车
    const cancelPickPage = await openPickerPage('/picker-cancel');
    check('选段模式取消：取消夹具页已加载且 page-translate 已注入',
      cancelPickPage.injected === true, String(cancelPickPage.injected));
    await enterPickerOn('/picker-cancel', swSessionForPicker);
    const slowTexts = [PICKER_SLOW_A, PICKER_SLOW_B, PICKER_SLOW_C];
    let pickerSlowStarted = 0;
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      pickerSlowStarted = slowTexts.filter((t) => requestsFor(t).length > 0).length;
      if (pickerSlowStarted >= 2) break;
    }
    check('选段模式取消：预取已在途（2 路预算内，慢速流给取消留出窗口）',
      pickerSlowStarted === 2, `started=${pickerSlowStarted}`);
    await sleep(700); // 让慢速 SSE 真的开始吐分片，此时取消才有可观测的「连接提前关闭」
    const pickerClosesBefore = fixtureState.earlyCloses;
    const pickerEscSent = await cancelPickPage.evalInPage(
      `(function(){ document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return 'esc'; })()`);
    check('选段模式取消：已按 Esc 退出选段模式', pickerEscSent === 'esc', String(pickerEscSent));
    let pickerAborted = 0;
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      pickerAborted = slowTexts.filter((t) => (requestsFor(t)[0] || {}).earlyClose === true).length;
      if (pickerAborted === 2) break;
    }
    check('选段模式取消：退出模式真正中止在途预取（mock 观测到连接提前关闭，未白烧配额）',
      fixtureState.earlyCloses > pickerClosesBefore,
      `earlyCloses ${pickerClosesBefore} → ${fixtureState.earlyCloses}`);
    check('选段模式取消：在途的两条预取都被中止', pickerAborted === 2, `aborted=${pickerAborted}`);
    const slowTotalAtEscape = slowTexts.reduce((sum, t) => sum + requestsFor(t).length, 0);
    await sleep(700);
    const slowTotalAfter = slowTexts.reduce((sum, t) => sum + requestsFor(t).length, 0);
    check('选段模式取消：排队中的第三条预取不再发车（退出后没有新请求）',
      slowTotalAfter === slowTotalAtEscape, `atEscape=${slowTotalAtEscape} after=${slowTotalAfter}`);
    await cdp.send('Target.closeTarget', { targetId: cancelPickPage.targetId });

    // (10.4) revert-page-translate：还原整页时立即退出选区模式、中止在途预取并清理译文 DOM
    const revertPickPage = await openPickerPage('/picker-cancel');
    check('还原整页：夹具页已加载且 page-translate 已注入',
      revertPickPage.injected === true, String(revertPickPage.injected));
    const revertCountsBefore = slowTexts.map((t) => requestsFor(t).length);
    await enterPickerOn('/picker-cancel', swSessionForPicker);
    let revertPickerShown = false;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if ((await revertPickPage.evalInPage(`!!document.querySelector('.ai-picker-overlay')`)) === true) {
        revertPickerShown = true;
        break;
      }
    }
    let revertStarted = 0;
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      revertStarted = slowTexts.reduce((sum, t, idx) => sum + (requestsFor(t).length - revertCountsBefore[idx]), 0);
      if (revertStarted >= 2) break;
    }
    check('还原整页：选段模式已生效且 2 条预取在途（第 3 条排队）',
      revertPickerShown === true && revertStarted === 2,
      JSON.stringify({ shown: revertPickerShown, started: revertStarted }));
    await sleep(600); // 让慢速 SSE 真正开始吐分片，此时中止才有可观测的「连接提前关闭」
    // 模拟页面上已有译文的 DOM（还原必须清掉译文块与原文标记）
    await revertPickPage.evalInPage(`(function(){
      var p = document.getElementById('ck-a');
      if (!p) return 'no-target';
      var fake = document.createElement('p');
      fake.className = 'ai-translation';
      fake.textContent = 'fake translation';
      p.after(fake);
      p.setAttribute('data-ai-translated', 'true');
      return 'ok';
    })()`);
    const revertClosesBefore = fixtureState.earlyCloses;
    const revertMsgRaw = await cdp.send('Runtime.evaluate', {
      expression: `new Promise(function(resolve){
        chrome.tabs.query({}, function(tabs){
          var t = tabs.find(function(x){
            var u = String(x.url || '').split('?')[0];
            return u.endsWith('/picker-cancel');
          });
          if (!t) return resolve('no-tab');
          chrome.tabs.sendMessage(t.id, { action: 'revert-page-translate' }, function(response){
            resolve(JSON.stringify({ response: response || null,
              lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null }));
          });
        });
      })`,
      returnByValue: true,
      awaitPromise: true,
    }, swSessionForPicker);
    const revertMsg = typeof revertMsgRaw.result?.result?.value === 'string' &&
      revertMsgRaw.result.result.value.startsWith('{')
      ? JSON.parse(revertMsgRaw.result.result.value) : null;
    check('还原整页：revert-page-translate 消息已送达页面',
      !!revertMsg && revertMsg.response && revertMsg.response.success === true &&
        revertMsg.lastError === null,
      JSON.stringify(revertMsg));
    let revertAborted = 0;
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      revertAborted = slowTexts.filter((t, idx) =>
        (requestsFor(t)[revertCountsBefore[idx]] || {}).earlyClose === true).length;
      if (revertAborted === 2) break;
    }
    check('还原整页：在途的两条预取被真正中止（mock 观测到连接提前关闭）',
      fixtureState.earlyCloses > revertClosesBefore && revertAborted === 2,
      `earlyCloses ${revertClosesBefore} → ${fixtureState.earlyCloses} aborted=${revertAborted}`);
    const revertTotalAtDone = slowTexts.reduce((sum, t) => sum + requestsFor(t).length, 0);
    await sleep(700);
    const revertTotalAfter = slowTexts.reduce((sum, t) => sum + requestsFor(t).length, 0);
    check('还原整页：排队中的第三条预取不再发车',
      revertTotalAfter === revertTotalAtDone, `atDone=${revertTotalAtDone} after=${revertTotalAfter}`);
    const revertDomRaw = await revertPickPage.evalInPage(`JSON.stringify({
      active: !!document.querySelector('.ai-picker-overlay'),
      translations: document.querySelectorAll('.ai-translation').length,
      translatedFlags: document.querySelectorAll('[data-ai-translated]').length
    })`);
    const revertDom = typeof revertDomRaw === 'string' && revertDomRaw.startsWith('{')
      ? JSON.parse(revertDomRaw) : null;
    check('还原整页：退出选区模式并清空译文块/译文标记',
      !!revertDom && revertDom.active === false &&
        revertDom.translations === 0 && revertDom.translatedFlags === 0,
      JSON.stringify(revertDom));
    await cdp.send('Target.closeTarget', { targetId: revertPickPage.targetId });
    await sleep(300);

    // ==================== 4.3.1) 控件附属文本按子树过滤（issue #82 / ticket #83） ====================
    // GitHub 复制控件：普通包装 <div> 包住 <button aria-labelledby> + tooltip <span>。
    // 选区翻译（悬停高亮 / 点击区块）与整页翻译都不得把包装容器当正文，也不得翻译/请求 tooltip 文案；
    // 同一容器里只要有正常正文，仍然只翻译正文段落。
    const controlPage = await openPickerPage('/control-subtext');
    check('控件附属文本：夹具页已加载且 page-translate 已注入',
      controlPage.injected === true, String(controlPage.injected));
    const controlEntered = await enterPickerOn('/control-subtext', swSessionForPicker);
    check('控件附属文本：已触发进入选段模式', controlEntered === 'sent', String(controlEntered));
    let controlPickerShown = false;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if ((await controlPage.evalInPage(`!!document.querySelector('.ai-picker-overlay')`)) === true) {
        controlPickerShown = true;
        break;
      }
    }
    check('控件附属文本：选段模式已生效（覆盖层存在）',
      controlPickerShown === true, String(controlPickerShown));
    await sleep(600); // 留出预取窗口：包装 div 的 tooltip 文案绝不能被预取外发
    check('控件附属文本：进入选段模式不预取 tooltip 文案',
      requestsFor(GITHUB_TOOLTIP_TEXT).length === 0,
      `requests=${requestsFor(GITHUB_TOOLTIP_TEXT).length}`);

    // 悬停包装 <div>（按钮 + tooltip 的普通父节点）：不得高亮、不得成为候选块
    const controlHoverRaw = await controlPage.evalInPage(`(function(){
      var btn = document.getElementById('gh-copy-btn');
      var wrapper = btn ? btn.parentElement : null;
      if (!wrapper) return JSON.stringify({ ok: false, reason: 'NO_WRAPPER' });
      var r = wrapper.getBoundingClientRect();
      var x = Math.round(r.left + 4), y = Math.round(r.top + 4);
      var hit = document.elementFromPoint(x, y);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      var overlay = document.querySelector('.ai-picker-overlay');
      return JSON.stringify({
        ok: true,
        hitWrapper: hit === wrapper,
        overlayDisplay: overlay ? getComputedStyle(overlay).display : 'NO_OVERLAY'
      });
    })()`);
    const controlHover = typeof controlHoverRaw === 'string' && controlHoverRaw.startsWith('{')
      ? JSON.parse(controlHoverRaw) : null;
    check('控件附属文本：悬停包装 div 不产生高亮框（无候选块）',
      !!controlHover && controlHover.ok === true && controlHover.hitWrapper === true &&
        controlHover.overlayDisplay === 'none',
      JSON.stringify(controlHover));

    // 点击同一包装 <div>：不插入译文、不显示翻译计数、不外发 tooltip 译请求
    const controlClickRaw = await controlPage.evalInPage(`(function(){
      var btn = document.getElementById('gh-copy-btn');
      var wrapper = btn ? btn.parentElement : null;
      if (!wrapper) return JSON.stringify({ ok: false, reason: 'NO_WRAPPER' });
      var r = wrapper.getBoundingClientRect();
      var x = Math.round(r.left + 4), y = Math.round(r.top + 4);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      var toast = document.getElementById('ai-translate-toast');
      var next = wrapper.nextElementSibling;
      return JSON.stringify({
        ok: true,
        wrapperTranslated: wrapper.hasAttribute('data-ai-translated'),
        insertedAfterWrapper: !!(next && next.classList.contains('ai-translation')),
        translations: document.querySelectorAll('.ai-translation').length,
        toastText: toast ? String(toast.textContent || '') : '',
        pickerActive: !!document.querySelector('.ai-picker-overlay')
      });
    })()`);
    const controlClick = typeof controlClickRaw === 'string' && controlClickRaw.startsWith('{')
      ? JSON.parse(controlClickRaw) : null;
    await sleep(500);
    const controlAfterClickRaw = await controlPage.evalInPage(`JSON.stringify({
      translations: document.querySelectorAll('.ai-translation').length,
      copyTranslated: document.getElementById('gh-copy-btn').hasAttribute('data-ai-translated'),
      tooltipTranslated: document.getElementById('_r_l_').hasAttribute('data-ai-translated')
    })`);
    let controlAfter = null;
    try { controlAfter = JSON.parse(controlAfterClickRaw); } catch { /* ignore */ }
    check('控件附属文本：点击包装 div 不插入译文、不显示翻译计数、picker 退出',
      !!controlClick && controlClick.ok === true &&
        controlClick.wrapperTranslated === false &&
        controlClick.insertedAfterWrapper === false &&
        controlClick.translations === 0 &&
        controlClick.toastText.indexOf('正在翻译') === -1 &&
        controlClick.pickerActive === false,
      JSON.stringify(controlClick));
    check('控件附属文本：点击包装 div 后无译文、按钮与 tooltip 未被标记翻译、无 tooltip 请求',
      !!controlAfter && controlAfter.translations === 0 && controlAfter.copyTranslated === false &&
        controlAfter.tooltipTranslated === false &&
        requestsFor(GITHUB_TOOLTIP_TEXT).length === 0,
      JSON.stringify({ after: controlAfter, requests: requestsFor(GITHUB_TOOLTIP_TEXT).length }));

    // 同一容器里还有正常段落：issue #99 新规则下容器内边距（12px > 8px）留白不出框、点击退出零请求；
    // 悬停/点击正文段落本身体只翻译该段落，不因内部含 tooltip 整块跳过。
    const mixedEntered = await enterPickerOn('/control-subtext', swSessionForPicker);
    let mixedPickerShown = false;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if ((await controlPage.evalInPage(`!!document.querySelector('.ai-picker-overlay')`)) === true) {
        mixedPickerShown = true;
        break;
      }
    }
    check('控件附属文本：重新进入选段模式（混排容器用例）',
      mixedEntered === 'sent' && mixedPickerShown === true,
      JSON.stringify({ sent: mixedEntered, shown: mixedPickerShown }));
    const mixedHoverRaw = await controlPage.evalInPage(`(async function(){
      var overlay = document.querySelector('.ai-picker-overlay');
      function hidden() {
        return !!overlay && getComputedStyle(overlay).display === 'none';
      }
      function targetMatches(id) {
        var el = document.getElementById(id);
        if (!overlay || !el) return false;
        if (getComputedStyle(overlay).display === 'none') return false;
        var r = el.getBoundingClientRect();
        return Math.abs(parseFloat(overlay.style.left) - (r.left + window.scrollX)) <= 1 &&
          Math.abs(parseFloat(overlay.style.top) - (r.top + window.scrollY)) <= 1 &&
          Math.abs(parseFloat(overlay.style.width) - r.width) <= 1 &&
          Math.abs(parseFloat(overlay.style.height) - r.height) <= 1;
      }
      function hover(x, y) {
        document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
        return new Promise(function(r){ setTimeout(r, 60); });
      }
      var container = document.getElementById('gh-mixed');
      if (!container) return JSON.stringify({ ok: false, reason: 'NO_CONTAINER' });
      var r = container.getBoundingClientRect();
      var px = Math.round(r.left + 4), py = Math.round(r.top + 4);
      var hitPadding = document.elementFromPoint(px, py);
      await hover(px, py);
      var paddingHidden = hidden();
      var para = document.getElementById('gh-mixed-para');
      var pr = para.getBoundingClientRect();
      await hover(Math.round(pr.left + pr.width / 2), Math.round(pr.top + pr.height / 2));
      var paraOk = targetMatches('gh-mixed-para');
      var level = overlay ? overlay.getAttribute('data-picker-level') : null;
      return JSON.stringify({
        ok: true,
        hitContainer: hitPadding === container,
        paddingHidden: paddingHidden,
        paraOk: paraOk,
        level: level
      });
    })()`);
    const mixedHover = typeof mixedHoverRaw === 'string' && mixedHoverRaw.startsWith('{')
      ? JSON.parse(mixedHoverRaw) : null;
    check('控件附属文本：悬停混排容器留白不出框、悬停正文段落框住该段落（不因含 tooltip 整块跳过）',
      !!mixedHover && mixedHover.ok === true && mixedHover.hitContainer === true &&
        mixedHover.paddingHidden === true && mixedHover.paraOk === true &&
        mixedHover.level === 'block',
      JSON.stringify(mixedHover));
    const mixedPaddingClickRaw = await controlPage.evalInPage(`(function(){
      var container = document.getElementById('gh-mixed');
      var r = container.getBoundingClientRect();
      var x = Math.round(r.left + 4), y = Math.round(r.top + 4);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({
        pickerActive: !!document.querySelector('.ai-picker-overlay'),
        translations: document.querySelectorAll('.ai-translation').length
      });
    })()`);
    let mixedPaddingClick = null;
    try { mixedPaddingClick = JSON.parse(mixedPaddingClickRaw); } catch { /* ignore */ }
    await sleep(300);
    const mixedPaddingReq = requestsFor(CONTROL_MIXED_TEXT).length;
    check('控件附属文本：点击混排容器留白立即退出且零请求、零译文',
      !!mixedPaddingClick && mixedPaddingClick.pickerActive === false &&
        mixedPaddingClick.translations === 0 && mixedPaddingReq === 0,
      JSON.stringify({ click: mixedPaddingClick, req: mixedPaddingReq }));

    // 点击留白已退出模式：重新进入模式，点击正文段落本身只翻译该段落（不翻译 tooltip）
    const mixedParaEntered = await enterPickerOn('/control-subtext', swSessionForPicker);
    let mixedParaShown = false;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if ((await controlPage.evalInPage(`!!document.querySelector('.ai-picker-overlay')`)) === true) {
        mixedParaShown = true;
        break;
      }
    }
    check('控件附属文本：点击留白退出后可重新进入选段模式（混排段落用例）',
      mixedParaEntered === 'sent' && mixedParaShown === true,
      JSON.stringify({ sent: mixedParaEntered, shown: mixedParaShown }));
    const mixedClickRaw = await controlPage.evalInPage(`(function(){
      var para = document.getElementById('gh-mixed-para');
      var r = para.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      var toast = document.getElementById('ai-translate-toast');
      return JSON.stringify({
        toastText: toast ? String(toast.textContent || '') : '',
        pickerActive: !!document.querySelector('.ai-picker-overlay')
      });
    })()`);
    const mixedClick = typeof mixedClickRaw === 'string' && mixedClickRaw.startsWith('{')
      ? JSON.parse(mixedClickRaw) : null;
    let mixedDone = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const raw = await controlPage.evalInPage(`(function(){
        var para = document.getElementById('gh-mixed-para');
        var next = para ? para.nextElementSibling : null;
        var tooltip = document.getElementById('_r_m_');
        return JSON.stringify({
          inserted: !!(next && next.classList.contains('ai-translation')),
          text: next ? String(next.textContent || '') : '',
          tooltipTranslated: !!(tooltip && tooltip.hasAttribute('data-ai-translated')),
          containerTranslations: document.getElementById('gh-mixed').querySelectorAll('.ai-translation').length
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.inserted) { mixedDone = parsed; break; }
      }
    }
    check('控件附属文本：点击正文段落只翻译该段落（叶子点击不弹容器批量计数、不翻译 tooltip）',
      !!mixedDone && mixedDone.inserted === true &&
        String(mixedDone.text).includes('[译]' + CONTROL_MIXED_TEXT) &&
        mixedDone.tooltipTranslated === false && mixedDone.containerTranslations === 1 &&
        !!mixedClick && mixedClick.pickerActive === false &&
        mixedClick.toastText.indexOf('正在翻译 1 个文本块') === -1 &&
        requestsFor(CONTROL_MIXED_TEXT).length === 1 &&
        requestsFor(GITHUB_TOOLTIP_TEXT).length === 0,
      JSON.stringify({ mixedDone, click: mixedClick,
        paraReq: requestsFor(CONTROL_MIXED_TEXT).length,
        tipReq: requestsFor(GITHUB_TOOLTIP_TEXT).length }));

    await cdp.send('Target.closeTarget', { targetId: controlPage.targetId });
    await sleep(400);

    // 整页翻译：同一夹具的包装 div/按钮/tooltip 均不翻译、不请求；混排正文与 README 正文照常翻译
    const controlAllPage = await openPickerPage('/control-subtext');
    check('控件附属文本（整页）：夹具页已加载且 page-translate 已注入',
      controlAllPage.injected === true, String(controlAllPage.injected));
    const controlAllTrigger = await cdp.send('Runtime.evaluate', {
      expression: `chrome.tabs.query({}, function (tabs) {
        var t = tabs.find(function (x) {
          return String(x.url || '').split('?')[0].endsWith('/control-subtext');
        });
        if (!t) return;
        chrome.tabs.sendMessage(t.id, { action: 'trigger-page-translate-all' }, function () {});
      }); 'sent'`,
      returnByValue: true,
    }, swSessionForPicker);
    check('控件附属文本（整页）：已触发整页翻译',
      controlAllTrigger.result?.result?.value === 'sent',
      JSON.stringify(controlAllTrigger.result?.result?.value));
    let controlAllState = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const raw = await controlAllPage.evalInPage(`(function(){
        var mixedPara = document.getElementById('gh-mixed-para');
        var readmePara = document.getElementById('control-readme-para');
        var btn = document.getElementById('gh-copy-btn');
        var wrapper = btn ? btn.parentElement : null;
        var tip = document.getElementById('_r_l_');
        var mixed = document.getElementById('gh-mixed');
        function nextIsTranslation(el) {
          var next = el ? el.nextElementSibling : null;
          return !!(next && next.classList.contains('ai-translation'));
        }
        return JSON.stringify({
          mixedInserted: nextIsTranslation(mixedPara),
          mixedText: nextIsTranslation(mixedPara) ? String(mixedPara.nextElementSibling.textContent || '') : '',
          readmeInserted: nextIsTranslation(readmePara),
          readmeText: nextIsTranslation(readmePara) ? String(readmePara.nextElementSibling.textContent || '') : '',
          wrapperTranslated: !!(wrapper && wrapper.hasAttribute('data-ai-translated')),
          wrapperNextTranslation: !!(wrapper && wrapper.nextElementSibling &&
            wrapper.nextElementSibling.classList.contains('ai-translation')),
          btnTranslated: !!(btn && btn.hasAttribute('data-ai-translated')),
          tipTranslated: !!(tip && tip.hasAttribute('data-ai-translated')),
          tipNextTranslation: !!(tip && tip.nextElementSibling &&
            tip.nextElementSibling.classList.contains('ai-translation')),
          stageTranslations: document.querySelectorAll('.gh-copy-stage .ai-translation').length,
          mixedTranslations: mixed ? mixed.querySelectorAll('.ai-translation').length : -1
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.mixedInserted && parsed.readmeInserted) { controlAllState = parsed; break; }
      }
    }
    check('控件附属文本（整页）：混排容器正文段落与 README 正文照常翻译',
      !!controlAllState && controlAllState.mixedInserted === true &&
        controlAllState.readmeInserted === true &&
        String(controlAllState.mixedText).includes('[译]' + CONTROL_MIXED_TEXT) &&
        String(controlAllState.readmeText).includes('[译]Use the Desktop App'),
      JSON.stringify(controlAllState && {
        mixed: controlAllState.mixedInserted,
        readme: controlAllState.readmeInserted,
      }));
    check('控件附属文本（整页）：包装 div/按钮/tooltip 均不被翻译，混排容器只产出 1 个译文块',
      !!controlAllState && controlAllState.wrapperTranslated === false &&
        controlAllState.wrapperNextTranslation === false &&
        controlAllState.btnTranslated === false &&
        controlAllState.tipTranslated === false &&
        controlAllState.tipNextTranslation === false &&
        controlAllState.stageTranslations === 0 &&
        controlAllState.mixedTranslations === 1,
      JSON.stringify(controlAllState));
    check('控件附属文本（整页）：请求日志中不出现 Copy code to clipboard',
      requestsFor(GITHUB_TOOLTIP_TEXT).length === 0,
      `requests=${requestsFor(GITHUB_TOOLTIP_TEXT).length}`);
    await cdp.send('Target.closeTarget', { targetId: controlAllPage.targetId });

    // ==================== 4.3.2) GitHub 风格 README 选区定位（issue #95 / #99） ====================
    // issue #99 新语义：与网站无关的语义块模型。悬停只精准命中原子块，>8px 大留白 / 已翻译块 / 译文块 /
    // 页签栏 / 控件 / tooltip 一律隐藏且点击空白干净退出；纯行内代码单元格不是候选、不发 [[c0]] 请求；
    // 混合行内代码单元格正常占位并在译文里还原。
    //
    // 以下 HTML 选区用例都断言「点击发出的请求数」，先关闭预翻译开关，避免进入模式时首屏预取的请求
    // 干扰计数（选段预取本身在 /picker 与 /picker-cancel 用例中单独验证）。
    const setPrefetchViaSw = async (value) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `new Promise(function(resolve){ chrome.storage.sync.set({ prefetchTranslation: ${value} }, function(){ resolve('ok'); }); })`,
        returnByValue: true,
        awaitPromise: true,
      }, swSessionForPicker);
      return res.result?.result?.value;
    };
    check('关闭「预翻译」开关（GitHub / 通用页 / SPA / 长页用例请求计数口径）',
      (await setPrefetchViaSw(false)) === 'ok');
    await sleep(400);

    const waitForOverlay = async (page) => {
      for (let i = 0; i < 60; i++) {
        await sleep(100);
        if ((await page.evalInPage(`!!document.querySelector('.ai-picker-overlay')`)) === true) return true;
      }
      return false;
    };

    // 真机探针：只读真实 DOM 几何与计算样式，供各夹具页共用（不改产品状态）
    const installPickerProbe = async (page) => {
      const res = await page.evalInPage(`(function(){
        window.__ptProbe = {
          overlay: function(){ return document.querySelector('.ai-picker-overlay'); },
          hidden: function(){
            var o = this.overlay();
            return !!o && getComputedStyle(o).display === 'none';
          },
          matchesEl: function(el){
            var o = this.overlay();
            if (!o || !el) return false;
            if (getComputedStyle(o).display === 'none') return false;
            var r = el.getBoundingClientRect();
            return Math.abs(parseFloat(o.style.left) - (r.left + window.scrollX)) <= 1 &&
              Math.abs(parseFloat(o.style.top) - (r.top + window.scrollY)) <= 1 &&
              Math.abs(parseFloat(o.style.width) - r.width) <= 1 &&
              Math.abs(parseFloat(o.style.height) - r.height) <= 1;
          },
          matchesId: function(id){ return this.matchesEl(document.getElementById(id)); },
          hover: function(x, y){
            document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
            return new Promise(function(r){ setTimeout(r, 60); });
          },
          center: function(id){
            var r = document.getElementById(id).getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          },
          press: function(key){
            var ev = new KeyboardEvent('keydown', { key: key, bubbles: true, cancelable: true });
            document.dispatchEvent(ev);
            return ev.defaultPrevented;
          },
          wheel: function(deltaY, altKey){
            var ev = new WheelEvent('wheel', { altKey: altKey !== false, deltaY: deltaY, bubbles: true, cancelable: true });
            document.dispatchEvent(ev);
            return ev.defaultPrevented;
          },
          level: function(){
            var o = this.overlay();
            return o ? o.getAttribute('data-picker-level') : null;
          }
        };
        return 'ok';
      })()`);
      return res === 'ok';
    };

    const ghPage = await openPickerPage('/github-readme', { width: 1000, height: 900 });
    check('GitHub README：夹具页已加载且 page-translate 已注入',
      ghPage.injected === true, String(ghPage.injected));
    await installPickerProbe(ghPage);
    const ghEntered = await enterPickerOn('/github-readme', swSessionForPicker);
    check('GitHub README：已触发进入选段模式', ghEntered === 'sent', String(ghEntered));
    const ghPickerShown = await waitForOverlay(ghPage);
    check('GitHub README：选段模式已生效（覆盖层存在）', ghPickerShown === true, String(ghPickerShown));
    await sleep(200);

    const ghHoverRaw = await ghPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var title = h.center('gh-title');
      await h.hover(title.x, title.y);
      var titleOk = h.matchesId('gh-title');
      var pd = document.getElementById('gh-desc').getBoundingClientRect();
      await h.hover(Math.round(pd.left + 8), Math.round(pd.top + pd.height / 2));
      var paraOk = h.matchesId('gh-desc');
      var link = h.center('gh-link');
      await h.hover(link.x, link.y);
      var linkOk = h.matchesId('gh-desc');
      var cell = h.center('gh-cell-plain');
      await h.hover(cell.x, cell.y);
      var cellOk = h.matchesId('gh-cell-plain');
      var linksA = h.center('gh-links-a');
      await h.hover(linksA.x, linksA.y);
      var linksOk = h.matchesId('gh-links');
      var mixedCell = h.center('gh-cell-mixed');
      await h.hover(mixedCell.x, mixedCell.y);
      var mixedCellOk = h.matchesId('gh-cell-mixed');
      var codeCell = h.center('gh-cell-code');
      await h.hover(codeCell.x, codeCell.y);
      var codeCellHidden = h.hidden();
      var article = document.getElementById('gh-readme-body');
      var paraRect = document.getElementById('gh-desc').getBoundingClientRect();
      var articleRect = article.getBoundingClientRect();
      var padX = Math.round(articleRect.right - 20);
      var padY = Math.round(paraRect.top + paraRect.height / 2);
      var padHit = document.elementFromPoint(padX, padY);
      await h.hover(padX, padY);
      var padRegionOk = h.matchesId('gh-readme-body') && h.level() === 'container';
      var wrap = document.getElementById('gh-clipboard-wrap');
      var wrapRect = wrap.getBoundingClientRect();
      var wrapX = Math.round(wrapRect.left + 8);
      var wrapY = Math.round(wrapRect.top + 8);
      var wrapHit = document.elementFromPoint(wrapX, wrapY);
      await h.hover(wrapX, wrapY);
      var wrapHidden = h.hidden();
      var tab = h.center('gh-tab-readme');
      await h.hover(tab.x, tab.y);
      var tabOk = h.hidden();
      var tabsRect = document.getElementById('gh-tabs').getBoundingClientRect();
      var tabsX = Math.round(tabsRect.left + 2);
      var tabsY = Math.round(tabsRect.top + 4);
      var tabsHit = document.elementFromPoint(tabsX, tabsY);
      await h.hover(tabsX, tabsY);
      var tabsOk = tabsHit === document.getElementById('gh-tabs') && h.hidden();
      var shell = document.getElementById('gh-control-shell');
      var shellRect = shell.getBoundingClientRect();
      var shellX = Math.round(shellRect.right - 4);
      var shellY = Math.round(shellRect.top + shellRect.height / 2);
      var shellHit = document.elementFromPoint(shellX, shellY);
      await h.hover(shellX, shellY);
      var shellOk = shellHit === shell && h.hidden();
      var tip = h.center('_gh_tip_');
      await h.hover(tip.x, tip.y);
      var tipOk = h.hidden();
      var classTip = document.getElementById('gh-class-tooltip');
      var ctRect = classTip.getBoundingClientRect();
      var ctX = Math.round(ctRect.left + 3);
      var ctY = Math.round(ctRect.bottom - 3);
      var ctHit = document.elementFromPoint(ctX, ctY);
      await h.hover(ctX, ctY);
      var classTipOk = ctHit === classTip && h.hidden();
      var classTipP = h.center('gh-class-tooltip-p');
      await h.hover(classTipP.x, classTipP.y);
      var classTipPHidden = h.hidden();
      var sidebar = document.getElementById('gh-sidebar');
      var sideRect = sidebar.getBoundingClientRect();
      var sideX = Math.round(sideRect.left + sideRect.width / 2);
      var sideY = Math.round(sideRect.bottom - 20);
      var sideHit = document.elementFromPoint(sideX, sideY);
      await h.hover(sideX, sideY);
      var sidebarRegionOk = sidebar && h.matchesId('gh-sidebar') && h.level() === 'container';
      return JSON.stringify({
        ok: true, titleOk: titleOk, paraOk: paraOk, linkOk: linkOk,
        cellOk: cellOk, linksOk: linksOk, mixedCellOk: mixedCellOk,
        codeCellHidden: codeCellHidden, padRegionOk: padRegionOk, wrapHidden: wrapHidden,
        tabOk: tabOk, tabsOk: tabsOk, shellOk: shellOk, tipOk: tipOk,
        classTipOk: classTipOk, classTipPHidden: classTipPHidden,
        sidebarRegionOk: sidebarRegionOk,
        padHitArticle: padHit === article, wrapHitWrap: wrapHit === wrap,
        tabsHitTabs: tabsHit === document.getElementById('gh-tabs'),
        shellHitShell: shellHit === shell,
        ctHitClassTip: ctHit === classTip, sideHitSidebar: sideHit === sidebar
      });
    })()`);
    const ghHover = typeof ghHoverRaw === 'string' && ghHoverRaw.startsWith('{')
      ? JSON.parse(ghHoverRaw) : null;
    check('GitHub README：悬停标题 / 段落 / 段落内链接 / 普通表格单元格都精准框住对应正文块',
      !!ghHover && ghHover.ok === true && ghHover.titleOk === true &&
        ghHover.paraOk === true && ghHover.linkOk === true && ghHover.cellOk === true,
      JSON.stringify(ghHover && {
        titleOk: ghHover.titleOk, paraOk: ghHover.paraOk,
        linkOk: ghHover.linkOk, cellOk: ghHover.cellOk
      }));
    check('GitHub README：悬停纯链接段落 / 混合行内代码单元格框住对应块',
      !!ghHover && ghHover.ok === true && ghHover.linksOk === true && ghHover.mixedCellOk === true,
      JSON.stringify(ghHover && { linksOk: ghHover.linksOk, mixedCellOk: ghHover.mixedCellOk }));
    check('GitHub README：悬停只含行内代码的单元格不出框（不再是候选块）',
      !!ghHover && ghHover.ok === true && ghHover.codeCellHidden === true,
      JSON.stringify(ghHover && { codeCellHidden: ghHover.codeCellHidden }));
    check('GitHub README：article 大留白自动归属 README 容器、侧栏空白归属侧栏容器，clipboard 外层空白仍隐藏',
      !!ghHover && ghHover.ok === true && ghHover.padHitArticle === true && ghHover.padRegionOk === true &&
        ghHover.wrapHitWrap === true && ghHover.wrapHidden === true &&
        ghHover.sideHitSidebar === true && ghHover.sidebarRegionOk === true,
      JSON.stringify(ghHover && {
        padHitArticle: ghHover.padHitArticle, padRegionOk: ghHover.padRegionOk,
        wrapHitWrap: ghHover.wrapHitWrap, wrapHidden: ghHover.wrapHidden,
        sideHitSidebar: ghHover.sideHitSidebar, sidebarRegionOk: ghHover.sidebarRegionOk
      }));
    check('GitHub README：页签栏 / 控件外壳 / tooltip 悬停不出框',
      !!ghHover && ghHover.ok === true && ghHover.tabOk === true &&
        ghHover.tabsHitTabs === true && ghHover.tabsOk === true &&
        ghHover.shellHitShell === true && ghHover.shellOk === true && ghHover.tipOk === true,
      JSON.stringify(ghHover && {
        tabOk: ghHover.tabOk, tabsHitTabs: ghHover.tabsHitTabs, tabsOk: ghHover.tabsOk,
        shellHitShell: ghHover.shellHitShell, shellOk: ghHover.shellOk, tipOk: ghHover.tipOk
      }));
    check('GitHub README：仅 class=tooltip 且内含 <p> 的容器及其内部 <p> 也不出框',
      !!ghHover && ghHover.ok === true && ghHover.ctHitClassTip === true &&
        ghHover.classTipOk === true && ghHover.classTipPHidden === true,
      JSON.stringify(ghHover && {
        ctHitClassTip: ghHover.ctHitClassTip, classTipOk: ghHover.classTipOk,
        classTipPHidden: ghHover.classTipPHidden
      }));

    // 快速连续移动后停住：不追加任何移动事件，rAF 合帧 + 尾事件也必须把高亮落到最后位置
    const ghRapidRaw = await ghPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var title = document.getElementById('gh-title').getBoundingClientRect();
      var cell = document.getElementById('gh-cell-plain').getBoundingClientRect();
      var sx = title.left + 10, sy = title.top + title.height / 2;
      var ex = cell.left + 10, ey = cell.top + cell.height / 2;
      for (var i = 0; i < 12; i++) {
        var t = i / 11;
        document.dispatchEvent(new MouseEvent('mousemove', {
          bubbles: true, cancelable: true,
          clientX: Math.round(sx + (ex - sx) * t),
          clientY: Math.round(sy + (ey - sy) * t)
        }));
      }
      await new Promise(function(r){ setTimeout(r, 120); });
      return JSON.stringify({
        ok: true,
        visible: !h.hidden(),
        finalCell: h.matchesId('gh-cell-plain')
      });
    })()`);
    const ghRapid = typeof ghRapidRaw === 'string' && ghRapidRaw.startsWith('{')
      ? JSON.parse(ghRapidRaw) : null;
    check('GitHub README：快速移动后停住，不再移动也能把高亮更新到最终位置',
      !!ghRapid && ghRapid.ok === true && ghRapid.visible === true && ghRapid.finalCell === true,
      JSON.stringify(ghRapid));

    // 悬停并点击页面正文区域之外的空白（body 右侧边距）：高亮框隐藏 → 立即退出模式、零误发请求、零译文
    const ghReqBeforeBlank = fixtureState.requests.length;
    const ghBlankClickRaw = await ghPage.evalInPage(`(async function(){
      var x = window.innerWidth - 20;
      var y = 300;
      var hit = document.elementFromPoint(x, y);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      await new Promise(function(r){ setTimeout(r, 60); });
      var overlay = document.querySelector('.ai-picker-overlay');
      var hidden = !overlay || getComputedStyle(overlay).display === 'none';
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({
        hitTag: hit ? hit.tagName : '',
        hidden: hidden,
        pickerActive: !!document.querySelector('.ai-picker-overlay'),
        translations: document.querySelectorAll('.ai-translation').length
      });
    })()`);
    let ghBlankClick = null;
    try { ghBlankClick = JSON.parse(ghBlankClickRaw); } catch { /* ignore */ }
    await sleep(400);
    const ghReqAfterBlank = fixtureState.requests.length;
    check('GitHub README：悬停并点击页面内容区域外的空白立即退出、零误发请求、零译文',
      !!ghBlankClick && (ghBlankClick.hitTag === 'BODY' || ghBlankClick.hitTag === 'HTML') &&
        ghBlankClick.hidden === true && ghBlankClick.pickerActive === false &&
        ghBlankClick.translations === 0 && ghReqAfterBlank === ghReqBeforeBlank,
      JSON.stringify({ click: ghBlankClick, reqBefore: ghReqBeforeBlank, reqAfter: ghReqAfterBlank }));

    // 点击留白已退出：重新进入模式，点击当前高亮段落只翻译该段落，不触发整篇 README / 整张卡片
    const ghDescEntered = await enterPickerOn('/github-readme', swSessionForPicker);
    const ghDescShown = await waitForOverlay(ghPage);
    check('GitHub README：点击留白退出后可重新进入选段模式（段落翻译用例）',
      ghDescEntered === 'sent' && ghDescShown === true,
      JSON.stringify({ sent: ghDescEntered, shown: ghDescShown }));
    await sleep(150);
    await ghPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var r = document.getElementById('gh-desc').getBoundingClientRect();
      var x = Math.round(r.left + 8), y = Math.round(r.top + r.height / 2);
      await h.hover(x, y);
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return 'clicked';
    })()`);
    let ghDone = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const raw = await ghPage.evalInPage(`(function(){
        var para = document.getElementById('gh-desc');
        var next = para ? para.nextElementSibling : null;
        var article = document.getElementById('gh-readme-body');
        var card = document.getElementById('gh-readme-card');
        return JSON.stringify({
          inserted: !!(next && next.classList.contains('ai-translation')),
          text: next && next.classList.contains('ai-translation') ? String(next.textContent || '') : '',
          translations: document.querySelectorAll('.ai-translation').length,
          articleTranslated: article ? article.hasAttribute('data-ai-translated') : true,
          cardTranslated: card ? card.hasAttribute('data-ai-translated') : true,
          tableTranslated: article ? article.querySelectorAll('table[data-ai-translated], td[data-ai-translated]').length : -1,
          pickerActive: !!document.querySelector('.ai-picker-overlay')
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.inserted) { ghDone = parsed; break; }
      }
    }
    const wholeReadmeRequests = fixtureState.requests.filter(
      (r) => r.text.includes(GH_README_TITLE) && r.text.includes(GH_README_PARA)
    );
    check('GitHub README：点击当前高亮段落只翻译该段落（不翻译整张卡片/tab 栏）',
      !!ghDone && ghDone.inserted === true && ghDone.translations === 1 &&
        String(ghDone.text).includes('[译]' + GH_README_PARA_TEXT) &&
        ghDone.articleTranslated === false && ghDone.cardTranslated === false &&
        ghDone.tableTranslated === 0 && ghDone.pickerActive === false,
      JSON.stringify(ghDone && {
        inserted: ghDone.inserted, translations: ghDone.translations,
        text: String(ghDone.text).slice(0, 80),
        articleTranslated: ghDone.articleTranslated, cardTranslated: ghDone.cardTranslated,
        tableTranslated: ghDone.tableTranslated, pickerActive: ghDone.pickerActive
      }));
    check('GitHub README：点击后没有发出整篇 README / 整张卡片的合并翻译请求',
      wholeReadmeRequests.length === 0 &&
        requestsFor(GITHUB_TOOLTIP_TEXT).length === 0 &&
        requestsFor(GH_README_PARA_TEXT).length === 1,
      JSON.stringify({ whole: wholeReadmeRequests.map((r) => r.text.slice(0, 60)),
        tooltip: requestsFor(GITHUB_TOOLTIP_TEXT).length,
        para: requestsFor(GH_README_PARA_TEXT).length }));

    // 再次进入选段模式：悬停已翻译原文 / .ai-translation 译文块 / article 留白均隐藏，点击不重复翻译、零请求
    const ghTransEntered = await enterPickerOn('/github-readme', swSessionForPicker);
    const ghTransShown = await waitForOverlay(ghPage);
    check('GitHub README：生成译文后可再次进入选段模式（已翻译块 / 译文块禁区用例）',
      ghTransEntered === 'sent' && ghTransShown === true,
      JSON.stringify({ entered: ghTransEntered, shown: ghTransShown }));
    await sleep(150);
    const ghTransHoverRaw = await ghPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var article = document.getElementById('gh-readme-body');
      var para = document.getElementById('gh-desc');
      var trans = article ? article.querySelector('.ai-translation') : null;
      if (!trans) return JSON.stringify({ ok: false, reason: 'MISSING' });
      function noteTrans() {
        return !h.hidden() && h.matchesEl(trans);
      }
      var pr = para.getBoundingClientRect();
      await h.hover(Math.round(pr.left + 8), Math.round(pr.top + pr.height / 2));
      var paraHidden = h.hidden();
      var seen1 = noteTrans();
      var tr = trans.getBoundingClientRect();
      await h.hover(Math.round(tr.left + tr.width / 2), Math.round(tr.top + tr.height / 2));
      var transHidden = h.hidden();
      var seen2 = noteTrans();
      var ar = article.getBoundingClientRect();
      var blankX = Math.round(ar.right - 20);
      var blankY = Math.round(tr.top + tr.height / 2);
      var hitBlank = document.elementFromPoint(blankX, blankY);
      await h.hover(blankX, blankY);
      var blankRegionOk = h.matchesId('gh-readme-body') && h.level() === 'container';
      var seen3 = noteTrans();
      return JSON.stringify({
        ok: true,
        paraHidden: paraHidden,
        transHidden: transHidden,
        blankHitArticle: hitBlank === article,
        blankRegionOk: blankRegionOk,
        matchedTransSeen: seen1 || seen2 || seen3
      });
    })()`);
    const ghTransHover = typeof ghTransHoverRaw === 'string' && ghTransHoverRaw.startsWith('{')
      ? JSON.parse(ghTransHoverRaw) : null;
    check('GitHub README：悬停已翻译原文 / .ai-translation 译文块不出框（不选中译文块），article 留白归属 README 容器',
      !!ghTransHover && ghTransHover.ok === true && ghTransHover.paraHidden === true &&
        ghTransHover.transHidden === true && ghTransHover.blankHitArticle === true &&
        ghTransHover.blankRegionOk === true && ghTransHover.matchedTransSeen === false,
      JSON.stringify(ghTransHover));

    const ghReqBeforeTransClick = fixtureState.requests.length;
    const ghTransClickRaw = await ghPage.evalInPage(`(function(){
      var trans = document.querySelector('#gh-readme-body .ai-translation');
      if (!trans) return JSON.stringify({ ok: false, reason: 'NO_TRANS' });
      var r = trans.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({
        ok: true,
        pickerActive: !!document.querySelector('.ai-picker-overlay'),
        translations: document.querySelectorAll('.ai-translation').length
      });
    })()`);
    let ghTransClick = null;
    try { ghTransClick = JSON.parse(ghTransClickRaw); } catch { /* ignore */ }
    await sleep(400);
    const ghReqAfterTransClick = fixtureState.requests.length;
    check('GitHub README：点击 .ai-translation 译文块立即退出、不重复翻译、零新请求',
      !!ghTransClick && ghTransClick.ok === true && ghTransClick.pickerActive === false &&
        ghTransClick.translations === 1 && ghReqAfterTransClick === ghReqBeforeTransClick,
      JSON.stringify({ click: ghTransClick, before: ghReqBeforeTransClick, after: ghReqAfterTransClick }));

    const ghTransParaEntered = await enterPickerOn('/github-readme', swSessionForPicker);
    const ghTransParaShown = await waitForOverlay(ghPage);
    await sleep(120);
    const ghReqBeforeTransParaClick = fixtureState.requests.length;
    const ghTransParaClickRaw = await ghPage.evalInPage(`(function(){
      var para = document.getElementById('gh-desc');
      var r = para.getBoundingClientRect();
      var x = Math.round(r.left + 8), y = Math.round(r.top + r.height / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({
        pickerActive: !!document.querySelector('.ai-picker-overlay'),
        translations: document.querySelectorAll('.ai-translation').length
      });
    })()`);
    let ghTransParaClick = null;
    try { ghTransParaClick = JSON.parse(ghTransParaClickRaw); } catch { /* ignore */ }
    await sleep(400);
    const ghReqAfterTransParaClick = fixtureState.requests.length;
    check('GitHub README：点击已翻译原文同样退出、不重复翻译、零新请求',
      ghTransParaEntered === 'sent' && ghTransParaShown === true &&
        !!ghTransParaClick && ghTransParaClick.pickerActive === false &&
        ghTransParaClick.translations === 1 &&
        ghReqAfterTransParaClick === ghReqBeforeTransParaClick,
      JSON.stringify({ entered: ghTransParaEntered, shown: ghTransParaShown,
        click: ghTransParaClick, before: ghReqBeforeTransParaClick, after: ghReqAfterTransParaClick }));

    // 只含行内代码的单元格：悬停不出框、点击不翻译、退出、零请求、不出现 [[c0]]
    const ghCodeEntered = await enterPickerOn('/github-readme', swSessionForPicker);
    const ghCodeShown = await waitForOverlay(ghPage);
    check('GitHub README：可再次进入选段模式（纯代码单元格用例）',
      ghCodeEntered === 'sent' && ghCodeShown === true,
      JSON.stringify({ entered: ghCodeEntered, shown: ghCodeShown }));
    await sleep(150);
    const ghCodeHoverRaw = await ghPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var td = document.getElementById('gh-cell-code');
      td.scrollIntoView({ block: 'center' });
      await new Promise(function(r){ setTimeout(r, 200); });
      var r = td.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      var hit = document.elementFromPoint(x, y);
      await h.hover(x, y);
      return JSON.stringify({
        ok: true,
        hidden: h.hidden(),
        hitInsideCell: !!(hit && td.contains(hit))
      });
    })()`);
    const ghCodeHover = typeof ghCodeHoverRaw === 'string' && ghCodeHoverRaw.startsWith('{')
      ? JSON.parse(ghCodeHoverRaw) : null;
    check('GitHub README：悬停只含行内代码的单元格不出框',
      !!ghCodeHover && ghCodeHover.ok === true && ghCodeHover.hidden === true &&
        ghCodeHover.hitInsideCell === true,
      JSON.stringify(ghCodeHover));
    const ghReqBeforeCodeClick = fixtureState.requests.length;
    const ghCodeClickRaw = await ghPage.evalInPage(`(function(){
      var td = document.getElementById('gh-cell-code');
      var r = td.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({ pickerActive: !!document.querySelector('.ai-picker-overlay') });
    })()`);
    let ghCodeClick = null;
    try { ghCodeClick = JSON.parse(ghCodeClickRaw); } catch { /* ignore */ }
    await sleep(500);
    const ghReqAfterCodeClick = fixtureState.requests.length;
    const ghCodeAfterRaw = await ghPage.evalInPage(`JSON.stringify({
      translations: document.querySelectorAll('.ai-translation').length,
      codeTranslated: document.getElementById('gh-cell-code').hasAttribute('data-ai-translated'),
      cellTrans: document.getElementById('gh-cell-code').querySelectorAll('.ai-translation').length,
      articleTranslated: document.getElementById('gh-readme-body').hasAttribute('data-ai-translated'),
      cardTranslated: document.getElementById('gh-readme-card').hasAttribute('data-ai-translated')
    })`);
    let ghCodeAfter = null;
    try { ghCodeAfter = JSON.parse(ghCodeAfterRaw); } catch { /* ignore */ }
    check('GitHub README：点击只含行内代码的单元格立即退出、不翻译、零请求、请求日志不出现 [[c0]]',
      !!ghCodeClick && ghCodeClick.pickerActive === false &&
        ghReqAfterCodeClick === ghReqBeforeCodeClick &&
        !!ghCodeAfter && ghCodeAfter.translations === 1 &&
        ghCodeAfter.codeTranslated === false && ghCodeAfter.cellTrans === 0 &&
        ghCodeAfter.articleTranslated === false && ghCodeAfter.cardTranslated === false &&
        requestsFor('[[c0]]').length === 0 &&
        fixtureState.requests.filter((r) => r.text.includes(GH_README_CELL_CODE)).length === 0,
      JSON.stringify({ click: ghCodeClick, after: ghCodeAfter,
        before: ghReqBeforeCodeClick, afterReq: ghReqAfterCodeClick,
        placeholderReq: requestsFor('[[c0]]').length }));

    // 混合行内代码单元格：正常框住；点击发出含 [[c0]] 占位符的请求一次，译文还原代码
    const ghMixedEntered = await enterPickerOn('/github-readme', swSessionForPicker);
    const ghMixedShown = await waitForOverlay(ghPage);
    check('GitHub README：纯代码单元格退出后可重新进入选段模式（混合代码单元格用例）',
      ghMixedEntered === 'sent' && ghMixedShown === true,
      JSON.stringify({ entered: ghMixedEntered, shown: ghMixedShown }));
    await sleep(150);
    const ghMixedHoverRaw = await ghPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var td = document.getElementById('gh-cell-mixed');
      td.scrollIntoView({ block: 'center' });
      await new Promise(function(r){ setTimeout(r, 200); });
      var r = td.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      await h.hover(x, y);
      return JSON.stringify({ ok: true, visible: !h.hidden(), matches: h.matchesId('gh-cell-mixed') });
    })()`);
    const ghMixedHover = typeof ghMixedHoverRaw === 'string' && ghMixedHoverRaw.startsWith('{')
      ? JSON.parse(ghMixedHoverRaw) : null;
    check('GitHub README：悬停混合行内代码单元格框住该单元格',
      !!ghMixedHover && ghMixedHover.ok === true && ghMixedHover.matches === true,
      JSON.stringify(ghMixedHover));
    const ghReqBeforeMixedClick = fixtureState.requests.length;
    const ghMixedClickRaw = await ghPage.evalInPage(`(function(){
      var td = document.getElementById('gh-cell-mixed');
      var r = td.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({ pickerActive: !!document.querySelector('.ai-picker-overlay') });
    })()`);
    let ghMixedClick = null;
    try { ghMixedClick = JSON.parse(ghMixedClickRaw); } catch { /* ignore */ }
    let ghMixedDone = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const raw = await ghPage.evalInPage(`(function(){
        var td = document.getElementById('gh-cell-mixed');
        var trans = td ? td.querySelector('.ai-translation') : null;
        var article = document.getElementById('gh-readme-body');
        var card = document.getElementById('gh-readme-card');
        return JSON.stringify({
          inserted: !!trans,
          text: trans ? String(trans.textContent || '') : '',
          tdTranslated: td ? td.getAttribute('data-ai-translated') : null,
          articleTranslated: article ? article.hasAttribute('data-ai-translated') : true,
          cardTranslated: card ? card.hasAttribute('data-ai-translated') : true,
          pickerActive: !!document.querySelector('.ai-picker-overlay')
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.inserted) { ghMixedDone = parsed; break; }
      }
    }
    await sleep(300);
    const ghMixedNewReqs = fixtureState.requests.slice(ghReqBeforeMixedClick);
    check('GitHub README：点击混合代码单元格发含 [[c0]] 的请求一次、译文还原代码、无纯占位符请求',
      !!ghMixedClick && ghMixedClick.pickerActive === false &&
        !!ghMixedDone && ghMixedDone.inserted === true &&
        String(ghMixedDone.text).includes('[译]' + GH_README_CELL_MIXED_DISPLAY) &&
        ghMixedDone.tdTranslated === 'true' &&
        ghMixedDone.articleTranslated === false && ghMixedDone.cardTranslated === false &&
        requestsFor(GH_README_CELL_MIXED_REQUEST).length === 1 &&
        ghMixedNewReqs.length === 1 &&
        requestsFor('[[c0]]').length === 0,
      JSON.stringify({ click: ghMixedClick, done: ghMixedDone,
        req: requestsFor(GH_README_CELL_MIXED_REQUEST).length,
        newReqs: ghMixedNewReqs.map((r) => r.text),
        placeholderReq: requestsFor('[[c0]]').length }));

    // 长 README（>30 个原子块）：悬停普通段落只框单段；鼠标移到 article 留白内自动归属整篇 README 容器
    // （不需要按键）；移回段落恢复单段；在留白处点击批量翻译容器内全部未翻译段落。
    const ghLongEntered = await enterPickerOn('/github-readme', swSessionForPicker);
    const ghLongShown = await waitForOverlay(ghPage);
    check('长 README：可重新进入选段模式（整篇容器放大用例）',
      ghLongEntered === 'sent' && ghLongShown === true,
      JSON.stringify({ entered: ghLongEntered, shown: ghLongShown }));
    await sleep(150);
    const ghLongExpandRaw = await ghPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var extra = document.getElementById('gh-extra-0');
      var article = document.getElementById('gh-readme-body');
      extra.scrollIntoView({ block: 'center' });
      await new Promise(function(r){ setTimeout(r, 250); });
      var er = extra.getBoundingClientRect();
      var ar = article.getBoundingClientRect();
      var ex = Math.round(er.left + 8);
      var ey = Math.round(er.top + er.height / 2);
      var bx = Math.round(ar.right - 40);
      var by = Math.round(er.top + er.height / 2);
      await h.hover(ex, ey);
      var hoverOk = h.matchesId('gh-extra-0') && h.level() === 'block';
      var blankHit = document.elementFromPoint(bx, by);
      await h.hover(bx, by);
      var containerOk = h.matchesId('gh-readme-body') && h.level() === 'container';
      await h.hover(ex, ey);
      var backBlockOk = h.matchesId('gh-extra-0') && h.level() === 'block';
      await h.hover(bx, by);
      var containerAgainOk = h.matchesId('gh-readme-body') && h.level() === 'container';
      return JSON.stringify({
        ok: true, hoverOk: hoverOk, blankHitArticle: blankHit === article,
        containerOk: containerOk, backBlockOk: backBlockOk,
        containerAgainOk: containerAgainOk
      });
    })()`);
    const ghLongExpand = typeof ghLongExpandRaw === 'string' && ghLongExpandRaw.startsWith('{')
      ? JSON.parse(ghLongExpandRaw) : null;
    check('长 README：悬停段落只框单段；移到 article 留白自动框整篇容器（无需按键）；移回段落恢复单段',
      !!ghLongExpand && ghLongExpand.ok === true && ghLongExpand.hoverOk === true &&
        ghLongExpand.blankHitArticle === true && ghLongExpand.containerOk === true &&
        ghLongExpand.backBlockOk === true && ghLongExpand.containerAgainOk === true,
      JSON.stringify(ghLongExpand));

    const ghLongReqBefore = fixtureState.requests.length;
    await ghPage.evalInPage(`(function(){
      var extra = document.getElementById('gh-extra-0');
      var article = document.getElementById('gh-readme-body');
      var er = extra.getBoundingClientRect();
      var ar = article.getBoundingClientRect();
      var x = Math.round(ar.right - 40), y = Math.round(er.top + er.height / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return 'clicked';
    })()`);
    let ghLongState = null;
    for (let i = 0; i < 120; i++) {
      await sleep(150);
      const raw = await ghPage.evalInPage(`(function(){
        var allTranslated = true;
        var allHaveBox = true;
        for (var i = 0; i < ${GH_README_EXTRA_COUNT}; i++) {
          var el = document.getElementById('gh-extra-' + i);
          if (!el) { allTranslated = false; allHaveBox = false; break; }
          if (el.getAttribute('data-ai-translated') !== 'true') allTranslated = false;
          var next = el.nextElementSibling;
          if (!next || !next.classList.contains('ai-translation')) allHaveBox = false;
        }
        var article = document.getElementById('gh-readme-body');
        var card = document.getElementById('gh-readme-card');
        return JSON.stringify({
          pickerActive: !!document.querySelector('.ai-picker-overlay'),
          allTranslated: allTranslated,
          allHaveBox: allHaveBox,
          translations: document.querySelectorAll('.ai-translation').length,
          articleMarked: article ? article.hasAttribute('data-ai-translated') : true,
          cardMarked: card ? card.hasAttribute('data-ai-translated') : true,
          tabMarked: document.getElementById('gh-tab-readme').hasAttribute('data-ai-translated')
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        ghLongState = parsed;
        if (parsed.allTranslated && parsed.allHaveBox && parsed.pickerActive === false) break;
      }
    }
    await sleep(300);
    const ghLongNewReqs = fixtureState.requests.slice(ghLongReqBefore);
    const ghLongAllRequests = [];
    for (let i = 0; i < GH_README_EXTRA_COUNT; i++) {
      ghLongAllRequests.push(`README extra paragraph ${i} for long article container expansion.`);
    }
    const ghLongExtraCounts = ghLongAllRequests.map((t) => ghLongNewReqs.filter((r) => r.text === t).length);
    check('长 README：放大到整篇后点击会批量翻译全部额外段落（每段恰好请求 1 次）',
      !!ghLongState && ghLongState.pickerActive === false &&
        ghLongState.allTranslated === true && ghLongState.allHaveBox === true &&
        ghLongExtraCounts.every((n) => n === 1),
      JSON.stringify({ state: ghLongState,
        reqCounts: { min: Math.min(...ghLongExtraCounts), max: Math.max(...ghLongExtraCounts) },
        newReqTotal: ghLongNewReqs.length }));
    check('长 README：整篇批量翻译不误标记外层 article/卡片/页签栏',
      !!ghLongState && ghLongState.articleMarked === false &&
        ghLongState.cardMarked === false && ghLongState.tabMarked === false,
      JSON.stringify(ghLongState && {
        articleMarked: ghLongState.articleMarked,
        cardMarked: ghLongState.cardMarked,
        tabMarked: ghLongState.tabMarked
      }));

    await cdp.send('Target.closeTarget', { targetId: ghPage.targetId });
    await sleep(300);

    // ==================== 4.3.3) 通用非 GitHub 页面（issue #99） ====================
    // 无 article、无 markdown-body：正文内链接框住所属段落；纯链接段落/列表可框；导航/页眉页脚链接不可框；
    // 普通 header 的标题/副标题可框；小尺寸 absolute 卡片/图注可框（废除几何一刀切）；纯代码不请求。
    const gpPage = await openPickerPage('/generic-page', { width: 1000, height: 900 });
    check('通用页：夹具页已加载且 page-translate 已注入',
      gpPage.injected === true, String(gpPage.injected));
    await installPickerProbe(gpPage);
    const gpEntered = await enterPickerOn('/generic-page', swSessionForPicker);
    check('通用页：已触发进入选段模式', gpEntered === 'sent', String(gpEntered));
    const gpShown = await waitForOverlay(gpPage);
    check('通用页：选段模式已生效（覆盖层存在）', gpShown === true, String(gpShown));
    await sleep(150);
    const gpHoverRaw = await gpPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var nav = h.center('gp-nav-link');
      await h.hover(nav.x, nav.y);
      var navHidden = h.hidden();
      var headLink = h.center('gp-head-link');
      await h.hover(headLink.x, headLink.y);
      var headLinkHidden = h.hidden();
      var footLink = h.center('gp-foot-link');
      await h.hover(footLink.x, footLink.y);
      var footLinkHidden = h.hidden();
      var headTitle = h.center('gp-head-title');
      await h.hover(headTitle.x, headTitle.y);
      var headTitleOk = h.matchesId('gp-head-title');
      var headSub = h.center('gp-head-sub');
      await h.hover(headSub.x, headSub.y);
      var headSubOk = h.matchesId('gp-head-sub');
      var link = h.center('gp-link');
      await h.hover(link.x, link.y);
      var paraLinkOk = h.matchesId('gp-para');
      var linksA = h.center('gp-links-a');
      await h.hover(linksA.x, linksA.y);
      var pureLinksOk = h.matchesId('gp-links');
      var refLink = h.center('gp-ref-one-link');
      await h.hover(refLink.x, refLink.y);
      var refListOk = h.matchesId('gp-ref-one');
      var floatCard = h.center('gp-float');
      await h.hover(floatCard.x, floatCard.y);
      var floatOk = h.matchesId('gp-float');
      var caption = h.center('gp-caption');
      await h.hover(caption.x, caption.y);
      var captionOk = h.matchesId('gp-caption');
      var mixedCode = h.center('gp-mixed-code');
      await h.hover(mixedCode.x, mixedCode.y);
      var mixedOk = h.matchesId('gp-mixed-code');
      var pureCode = h.center('gp-pure-code');
      await h.hover(pureCode.x, pureCode.y);
      var pureCodeHidden = h.hidden();
      var codeCell = h.center('gp-cell-code');
      await h.hover(codeCell.x, codeCell.y);
      var codeCellHidden = h.hidden();
      var plainCell = h.center('gp-cell-plain');
      await h.hover(plainCell.x, plainCell.y);
      var plainCellOk = h.matchesId('gp-cell-plain');
      return JSON.stringify({
        ok: true,
        navHidden: navHidden, headLinkHidden: headLinkHidden, footLinkHidden: footLinkHidden,
        headTitleOk: headTitleOk, headSubOk: headSubOk,
        paraLinkOk: paraLinkOk, pureLinksOk: pureLinksOk, refListOk: refListOk,
        floatOk: floatOk, captionOk: captionOk, mixedOk: mixedOk,
        pureCodeHidden: pureCodeHidden, codeCellHidden: codeCellHidden, plainCellOk: plainCellOk
      });
    })()`);
    const gpHover = typeof gpHoverRaw === 'string' && gpHoverRaw.startsWith('{')
      ? JSON.parse(gpHoverRaw) : null;
    check('通用页：顶部 nav 链接与页眉/页脚站点链接不出框；普通 header 的标题/副标题可框',
      !!gpHover && gpHover.ok === true && gpHover.navHidden === true &&
        gpHover.headLinkHidden === true && gpHover.footLinkHidden === true &&
        gpHover.headTitleOk === true && gpHover.headSubOk === true,
      JSON.stringify(gpHover && {
        navHidden: gpHover.navHidden, headLinkHidden: gpHover.headLinkHidden,
        footLinkHidden: gpHover.footLinkHidden, headTitleOk: gpHover.headTitleOk,
        headSubOk: gpHover.headSubOk
      }));
    check('通用页：段落内链接框住整个段落；纯链接段落与纯链接列表项可框',
      !!gpHover && gpHover.ok === true && gpHover.paraLinkOk === true &&
        gpHover.pureLinksOk === true && gpHover.refListOk === true,
      JSON.stringify(gpHover && {
        paraLinkOk: gpHover.paraLinkOk, pureLinksOk: gpHover.pureLinksOk, refListOk: gpHover.refListOk
      }));
    check('通用页：小尺寸 absolute 普通信息卡片与图注正常可框（废除几何一刀切）',
      !!gpHover && gpHover.ok === true && gpHover.floatOk === true && gpHover.captionOk === true,
      JSON.stringify(gpHover && { floatOk: gpHover.floatOk, captionOk: gpHover.captionOk }));
    check('通用页：混合行内代码段落与普通单元格可框；仅行内代码单元格/纯代码段落不出框',
      !!gpHover && gpHover.ok === true && gpHover.mixedOk === true &&
        gpHover.plainCellOk === true && gpHover.codeCellHidden === true &&
        gpHover.pureCodeHidden === true,
      JSON.stringify(gpHover && {
        mixedOk: gpHover.mixedOk, plainCellOk: gpHover.plainCellOk,
        codeCellHidden: gpHover.codeCellHidden, pureCodeHidden: gpHover.pureCodeHidden
      }));

    // 点击小尺寸 absolute 卡片：翻译该卡片（请求 1 条）
    const gpReqBeforeFloat = fixtureState.requests.length;
    await gpPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var el = document.getElementById('gp-float');
      var r = el.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      await h.hover(x, y);
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return 'clicked';
    })()`);
    let gpFloatDone = null;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const raw = await gpPage.evalInPage(`(function(){
        var el = document.getElementById('gp-float');
        var next = el ? el.nextElementSibling : null;
        return JSON.stringify({
          inserted: !!(next && next.classList.contains('ai-translation')),
          text: next && next.classList.contains('ai-translation') ? String(next.textContent || '') : '',
          pickerActive: !!document.querySelector('.ai-picker-overlay')
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.inserted) { gpFloatDone = parsed; break; }
      }
    }
    const gpFloatNewReqs = fixtureState.requests.slice(gpReqBeforeFloat);
    check('通用页：点击小尺寸 absolute 卡片翻译该卡片并退出（请求 1 条）',
      !!gpFloatDone && gpFloatDone.inserted === true &&
        String(gpFloatDone.text).includes('[译]' + GP_FLOAT_TEXT) &&
        gpFloatDone.pickerActive === false &&
        gpFloatNewReqs.length === 1 && gpFloatNewReqs[0].text === GP_FLOAT_TEXT,
      JSON.stringify({ done: gpFloatDone, reqs: gpFloatNewReqs.map((r) => r.text) }));

    // 重新进入：点击混合行内代码段落 → 请求含 [[c0]]，译文还原 npm install
    const gpMixedEntered = await enterPickerOn('/generic-page', swSessionForPicker);
    const gpMixedShown = await waitForOverlay(gpPage);
    check('通用页：点击卡片退出后可重新进入选段模式（混合代码段落用例）',
      gpMixedEntered === 'sent' && gpMixedShown === true,
      JSON.stringify({ entered: gpMixedEntered, shown: gpMixedShown }));
    await sleep(150);
    const gpReqBeforeMixed = fixtureState.requests.length;
    await gpPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var el = document.getElementById('gp-mixed-code');
      var r = el.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      await h.hover(x, y);
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return 'clicked';
    })()`);
    let gpMixedDone = null;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const raw = await gpPage.evalInPage(`(function(){
        var el = document.getElementById('gp-mixed-code');
        var next = el ? el.nextElementSibling : null;
        return JSON.stringify({
          inserted: !!(next && next.classList.contains('ai-translation')),
          text: next && next.classList.contains('ai-translation') ? String(next.textContent || '') : '',
          translated: el ? el.getAttribute('data-ai-translated') : null,
          pickerActive: !!document.querySelector('.ai-picker-overlay')
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.inserted) { gpMixedDone = parsed; break; }
      }
    }
    const gpMixedNewReqs = fixtureState.requests.slice(gpReqBeforeMixed);
    check('通用页：点击混合行内代码段落正常占位（请求含 [[c0]] 一次）且译文还原代码',
      !!gpMixedDone && gpMixedDone.inserted === true &&
        String(gpMixedDone.text).includes('[译]' + GP_MIXED_CODE_DISPLAY) &&
        gpMixedDone.translated === 'true' && gpMixedDone.pickerActive === false &&
        gpMixedNewReqs.length === 1 &&
        gpMixedNewReqs[0].text === GP_MIXED_CODE_REQUEST &&
        requestsFor('[[c0]]').length === 0,
      JSON.stringify({ done: gpMixedDone, reqs: gpMixedNewReqs.map((r) => r.text),
        placeholderReq: requestsFor('[[c0]]').length }));

    // 重新进入：悬停/点击仅含行内代码的单元格：不出框、不翻译、零请求
    const gpCodeEntered = await enterPickerOn('/generic-page', swSessionForPicker);
    const gpCodeShown = await waitForOverlay(gpPage);
    check('通用页：混合代码段落退出后可重新进入选段模式（纯代码单元格用例）',
      gpCodeEntered === 'sent' && gpCodeShown === true,
      JSON.stringify({ entered: gpCodeEntered, shown: gpCodeShown }));
    await sleep(150);
    const gpCellHoverRaw = await gpPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var td = document.getElementById('gp-cell-code');
      td.scrollIntoView({ block: 'center' });
      await new Promise(function(r){ setTimeout(r, 180); });
      var r = td.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      var hit = document.elementFromPoint(x, y);
      await h.hover(x, y);
      return JSON.stringify({
        ok: true,
        hidden: h.hidden(),
        hitInsideCell: !!(hit && td.contains(hit))
      });
    })()`);
    const gpCellHover = typeof gpCellHoverRaw === 'string' && gpCellHoverRaw.startsWith('{')
      ? JSON.parse(gpCellHoverRaw) : null;
    check('通用页：悬停仅含行内代码的单元格不出框',
      !!gpCellHover && gpCellHover.ok === true && gpCellHover.hidden === true &&
        gpCellHover.hitInsideCell === true,
      JSON.stringify(gpCellHover));
    const gpReqBeforeCodeClick = fixtureState.requests.length;
    const gpCellClickRaw = await gpPage.evalInPage(`(function(){
      var td = document.getElementById('gp-cell-code');
      var r = td.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({ pickerActive: !!document.querySelector('.ai-picker-overlay') });
    })()`);
    let gpCellClick = null;
    try { gpCellClick = JSON.parse(gpCellClickRaw); } catch { /* ignore */ }
    await sleep(400);
    const gpReqAfterCodeClick = fixtureState.requests.length;
    const gpCellAfterRaw = await gpPage.evalInPage(`JSON.stringify({
      translations: document.querySelectorAll('.ai-translation').length,
      cellTranslated: document.getElementById('gp-cell-code').hasAttribute('data-ai-translated'),
      cellTrans: document.getElementById('gp-cell-code').querySelectorAll('.ai-translation').length
    })`);
    let gpCellAfter = null;
    try { gpCellAfter = JSON.parse(gpCellAfterRaw); } catch { /* ignore */ }
    check('通用页：点击仅含行内代码的单元格立即退出、不翻译、零请求、不出现 [[c0]] 请求',
      !!gpCellClick && gpCellClick.pickerActive === false &&
        gpReqAfterCodeClick === gpReqBeforeCodeClick &&
        !!gpCellAfter && gpCellAfter.translations === 2 &&
        gpCellAfter.cellTranslated === false && gpCellAfter.cellTrans === 0 &&
        requestsFor('[[c0]]').length === 0,
      JSON.stringify({ click: gpCellClick, after: gpCellAfter,
        before: gpReqBeforeCodeClick, afterReq: gpReqAfterCodeClick,
        placeholderReq: requestsFor('[[c0]]').length }));
    await cdp.send('Target.closeTarget', { targetId: gpPage.targetId });
    await sleep(300);

    // ==================== 4.3.4) 空白归属容器区域 + 区域外空白退出（区域选区模型） ====================
    const gapPage = await openPickerPage('/spacing-page', { width: 1000, height: 900 });
    check('行间缝隙：夹具页已加载且 page-translate 已注入',
      gapPage.injected === true, String(gapPage.injected));
    await installPickerProbe(gapPage);
    await enterPickerOn('/spacing-page', swSessionForPicker);
    const gapShown = await waitForOverlay(gapPage);
    check('行间缝隙：选段模式已生效（覆盖层存在）', gapShown === true, String(gapShown));
    await sleep(150);
    const gapHoverRaw = await gapPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var a = document.getElementById('gap-a').getBoundingClientRect();
      var b = document.getElementById('gap-b').getBoundingClientRect();
      var gapSmall = b.top - a.bottom;
      var bigA = document.getElementById('big-a').getBoundingClientRect();
      var bigB = document.getElementById('big-b').getBoundingClientRect();
      var gapBig = bigB.top - bigA.bottom;
      var smallX = Math.round(a.left + a.width / 2);
      await h.hover(smallX, Math.round((a.bottom + b.top) / 2));
      var smallGapGroupOk = h.matchesId('gap6-group') && h.level() === 'container';
      var bigX = Math.round(bigA.left + bigA.width / 2);
      var bigMidY = Math.round((bigA.bottom + bigB.top) / 2);
      await h.hover(bigX, bigMidY);
      var bigGapGroupOk = h.matchesId('gap24-group') && h.level() === 'container';
      var sideX = 5;
      var sideY = Math.round(bigA.top + bigA.height / 2);
      await h.hover(sideX, sideY);
      var sideBlankHidden = h.hidden();
      return JSON.stringify({
        ok: true,
        gapSmall: gapSmall,
        gapBig: gapBig,
        smallGapGroupOk: smallGapGroupOk,
        bigGapGroupOk: bigGapGroupOk,
        sideBlankHidden: sideBlankHidden
      });
    })()`);
    const gapHover = typeof gapHoverRaw === 'string' && gapHoverRaw.startsWith('{')
      ? JSON.parse(gapHoverRaw) : null;
    check('行间缝隙：flex gap 实际间距为 6px 与 24px',
      !!gapHover && gapHover.ok === true &&
        gapHover.gapSmall > 0 && gapHover.gapSmall <= 8 && gapHover.gapBig > 8,
      JSON.stringify(gapHover && { gapSmall: gapHover.gapSmall, gapBig: gapHover.gapBig }));
    check('空白归属区域：段落缝隙（6px / 24px）落在所在分组容器内 → 高亮分组容器',
      !!gapHover && gapHover.ok === true && gapHover.smallGapGroupOk === true &&
        gapHover.bigGapGroupOk === true,
      JSON.stringify(gapHover && {
        smallGapGroupOk: gapHover.smallGapGroupOk, bigGapGroupOk: gapHover.bigGapGroupOk
      }));
    check('页面侧边空白（不属于任何容器）不出框',
      !!gapHover && gapHover.ok === true && gapHover.sideBlankHidden === true,
      JSON.stringify(gapHover && { sideBlankHidden: gapHover.sideBlankHidden }));

    const gapReqBeforeClick = fixtureState.requests.length;
    const gapClickRaw = await gapPage.evalInPage(`(function(){
      var bigA = document.getElementById('big-a').getBoundingClientRect();
      var x = 5;
      var y = Math.round(bigA.top + bigA.height / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({
        pickerActive: !!document.querySelector('.ai-picker-overlay'),
        translations: document.querySelectorAll('.ai-translation').length
      });
    })()`);
    let gapClick = null;
    try { gapClick = JSON.parse(gapClickRaw); } catch { /* ignore */ }
    await sleep(400);
    const gapReqAfterClick = fixtureState.requests.length;
    check('点击区域外空白立即退出、零误发请求、零译文',
      !!gapClick && gapClick.pickerActive === false && gapClick.translations === 0 &&
        gapReqAfterClick === gapReqBeforeClick,
      JSON.stringify({ click: gapClick, before: gapReqBeforeClick, after: gapReqAfterClick }));

    await enterPickerOn('/spacing-page', swSessionForPicker);
    const gapShown2 = await waitForOverlay(gapPage);
    await sleep(150);
    const gapReqBeforeGroupClick = fixtureState.requests.length;
    await gapPage.evalInPage(`(function(){
      var bigA = document.getElementById('big-a').getBoundingClientRect();
      var bigB = document.getElementById('big-b').getBoundingClientRect();
      var x = Math.round(bigA.left + bigA.width / 2);
      var y = Math.round((bigA.bottom + bigB.top) / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return 'clicked';
    })()`);
    let gapGroupDone = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const raw = await gapPage.evalInPage(`JSON.stringify({
        aTranslated: document.getElementById('big-a').getAttribute('data-ai-translated'),
        bTranslated: document.getElementById('big-b').getAttribute('data-ai-translated'),
        aInserted: document.getElementById('big-a').nextElementSibling &&
          document.getElementById('big-a').nextElementSibling.classList.contains('ai-translation'),
        bInserted: document.getElementById('big-b').nextElementSibling &&
          document.getElementById('big-b').nextElementSibling.classList.contains('ai-translation'),
        pickerActive: !!document.querySelector('.ai-picker-overlay')
      })`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        gapGroupDone = parsed;
        if (parsed.aTranslated === 'true' && parsed.bTranslated === 'true' &&
            parsed.aInserted && parsed.bInserted && parsed.pickerActive === false) break;
      }
    }
    await sleep(300);
    const gapGroupReqs = fixtureState.requests.slice(gapReqBeforeGroupClick);
    check('点击分组留白批量翻译容器内全部段落（2 段各 1 次请求）',
      gapShown2 === true && !!gapGroupDone &&
        gapGroupDone.aTranslated === 'true' && gapGroupDone.bTranslated === 'true' &&
        gapGroupDone.aInserted === true && gapGroupDone.bInserted === true &&
        gapGroupDone.pickerActive === false &&
        requestsFor(GAP_BIG_A).length === 1 && requestsFor(GAP_BIG_B).length === 1 &&
        gapGroupReqs.length === 2,
      JSON.stringify({ done: gapGroupDone, reqs: gapGroupReqs.map((r) => r.text) }));
    await cdp.send('Target.closeTarget', { targetId: gapPage.targetId });
    await sleep(300);

    // ==================== 4.3.5) 折叠 details 与展开（issue #99） ====================
    const detPage = await openPickerPage('/details-page', { width: 1000, height: 900 });
    check('折叠 details：夹具页已加载且 page-translate 已注入',
      detPage.injected === true, String(detPage.injected));
    await installPickerProbe(detPage);
    await enterPickerOn('/details-page', swSessionForPicker);
    const detShown = await waitForOverlay(detPage);
    check('折叠 details：选段模式已生效（覆盖层存在）', detShown === true, String(detShown));
    await sleep(150);
    const detClosedRaw = await detPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var summary = document.getElementById('det-summary').getBoundingClientRect();
      await h.hover(Math.round(summary.left + summary.width / 2), Math.round(summary.top + summary.height / 2));
      var summaryOk = h.matchesId('det-summary');
      var closed = document.getElementById('det-closed').getBoundingClientRect();
      var px = Math.round(closed.left + 10);
      var py = Math.round(closed.bottom - 8);
      var paddingHit = document.elementFromPoint(px, py);
      await h.hover(px, py);
      var closedPaddingHidden = h.hidden();
      var openPara = document.getElementById('det-open-para').getBoundingClientRect();
      await h.hover(Math.round(openPara.left + openPara.width / 2), Math.round(openPara.top + openPara.height / 2));
      var openParaOk = h.matchesId('det-open-para');
      document.getElementById('det-closed').setAttribute('open', '');
      await new Promise(function(r){ setTimeout(r, 450); });
      var hiddenPara = document.getElementById('det-hidden').getBoundingClientRect();
      await h.hover(Math.round(hiddenPara.left + hiddenPara.width / 2), Math.round(hiddenPara.top + hiddenPara.height / 2));
      var expandedParaOk = h.matchesId('det-hidden');
      return JSON.stringify({
        ok: true,
        summaryOk: summaryOk,
        closedPaddingHit: !!(paddingHit && paddingHit.id === 'det-closed'),
        closedPaddingHidden: closedPaddingHidden,
        openParaOk: openParaOk,
        expandedParaOk: expandedParaOk
      });
    })()`);
    const detClosed = typeof detClosedRaw === 'string' && detClosedRaw.startsWith('{')
      ? JSON.parse(detClosedRaw) : null;
    check('折叠 details：折叠态只框 summary（下方隐藏区域不出框）；展开态内部段落可框',
      !!detClosed && detClosed.ok === true && detClosed.summaryOk === true &&
        detClosed.closedPaddingHit === true && detClosed.closedPaddingHidden === true &&
        detClosed.openParaOk === true && detClosed.expandedParaOk === true,
      JSON.stringify(detClosed));

    const detRefoldRaw = await detPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      document.getElementById('det-closed').removeAttribute('open');
      await new Promise(function(r){ setTimeout(r, 450); });
      var c = h.center('det-summary');
      await h.hover(c.x, c.y);
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: c.x, clientY: c.y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: c.x, clientY: c.y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: c.x, clientY: c.y }));
      return 'clicked';
    })()`);
    let detSummaryDone = null;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const raw = await detPage.evalInPage(`(function(){
        var summary = document.getElementById('det-summary');
        var trans = summary ? summary.querySelector('.ai-translation') : null;
        return JSON.stringify({
          inserted: !!trans,
          text: trans ? String(trans.textContent || '') : '',
          visible: !!(trans && trans.offsetHeight > 0),
          summaryTranslated: summary ? summary.getAttribute('data-ai-translated') : null,
          closed: !document.getElementById('det-closed').hasAttribute('open'),
          pickerActive: !!document.querySelector('.ai-picker-overlay')
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.inserted) { detSummaryDone = parsed; break; }
      }
    }
    check('折叠 details：点击 summary 翻译并插入 summary 内部、折叠态下译文可见（请求 1 条）',
      detRefoldRaw === 'clicked' && !!detSummaryDone && detSummaryDone.inserted === true &&
        String(detSummaryDone.text).includes('[译]' + DETAILS_SUMMARY) &&
        detSummaryDone.visible === true && detSummaryDone.summaryTranslated === 'true' &&
        detSummaryDone.closed === true && detSummaryDone.pickerActive === false &&
        requestsFor(DETAILS_SUMMARY).length === 1 &&
        requestsFor(DETAILS_HIDDEN).length === 0,
      JSON.stringify({ done: detSummaryDone,
        summaryReq: requestsFor(DETAILS_SUMMARY).length,
        hiddenReq: requestsFor(DETAILS_HIDDEN).length }));
    await cdp.send('Target.closeTarget', { targetId: detPage.targetId });
    await sleep(300);

    // ==================== 4.3.6) 全 div SPA + 主动升降级容器（issue #99） ====================
    const spaPage = await openPickerPage('/div-spa', { width: 1000, height: 900 });
    check('全 div SPA：夹具页已加载且 page-translate 已注入',
      spaPage.injected === true, String(spaPage.injected));
    await installPickerProbe(spaPage);
    await enterPickerOn('/div-spa', swSessionForPicker);
    const spaShown = await waitForOverlay(spaPage);
    check('全 div SPA：选段模式已生效（覆盖层存在）', spaShown === true, String(spaShown));
    await sleep(150);

    const spaBasicRaw = await spaPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var a = h.center('spa-a');
      await h.hover(a.x, a.y);
      var leafOk = h.matchesId('spa-a') && h.level() === 'block' && !h.matchesId('spa-card');
      var card = document.getElementById('spa-card').getBoundingClientRect();
      await h.hover(Math.round(card.left + 6), Math.round(card.top + 6));
      var cardPaddingRegionOk = h.matchesId('spa-card') && h.level() === 'container';
      await h.hover(a.x, a.y);
      var expandPrevented = h.press(']');
      await new Promise(function(r){ setTimeout(r, 50); });
      var expandedOk = h.matchesId('spa-card') && h.level() === 'container';
      var topPrevented = h.press(']');
      await new Promise(function(r){ setTimeout(r, 50); });
      var stayTopOk = h.matchesId('spa-card') && h.level() === 'container' && topPrevented === false;
      var shrinkPrevented = h.press('[');
      await new Promise(function(r){ setTimeout(r, 50); });
      var shrunkOk = h.matchesId('spa-a') && h.level() === 'block';
      var expandPreventedArrow = h.press('ArrowDown');
      await new Promise(function(r){ setTimeout(r, 50); });
      var arrowExpandedOk = h.matchesId('spa-card') && h.level() === 'container';
      var shrinkPreventedArrow = h.press('ArrowUp');
      await new Promise(function(r){ setTimeout(r, 50); });
      var arrowShrunkOk = h.matchesId('spa-a') && h.level() === 'block';
      var wheelExpandPrevented = h.wheel(-120);
      await new Promise(function(r){ setTimeout(r, 50); });
      var wheelExpandedOk = h.matchesId('spa-card') && h.level() === 'container';
      var wheelShrinkPrevented = h.wheel(120);
      await new Promise(function(r){ setTimeout(r, 50); });
      var wheelShrunkOk = h.matchesId('spa-a') && h.level() === 'block';
      return JSON.stringify({
        ok: true,
        leafOk: leafOk,
        cardPaddingRegionOk: cardPaddingRegionOk,
        expandPrevented: expandPrevented,
        expandedOk: expandedOk,
        stayTopOk: stayTopOk,
        shrinkPrevented: shrinkPrevented,
        shrunkOk: shrunkOk,
        arrowExpandPrevented: expandPreventedArrow,
        arrowExpandedOk: arrowExpandedOk,
        arrowShrinkPrevented: shrinkPreventedArrow,
        arrowShrunkOk: arrowShrunkOk,
        wheelExpandPrevented: wheelExpandPrevented,
        wheelExpandedOk: wheelExpandedOk,
        wheelShrinkPrevented: wheelShrinkPrevented,
        wheelShrunkOk: wheelShrunkOk
      });
    })()`);
    const spaBasic = typeof spaBasicRaw === 'string' && spaBasicRaw.startsWith('{')
      ? JSON.parse(spaBasicRaw) : null;
    check('全 div SPA：悬停文本只框叶子 div（单段）；卡片留白自动归属卡片容器（不框 main/body）',
      !!spaBasic && spaBasic.ok === true && spaBasic.leafOk === true &&
        spaBasic.cardPaddingRegionOk === true,
      JSON.stringify(spaBasic && { leafOk: spaBasic.leafOk, cardPaddingRegionOk: spaBasic.cardPaddingRegionOk }));
    check('全 div SPA：按 ] 放大到卡片容器（到顶不吞键）；按 [ 缩回叶子块',
      !!spaBasic && spaBasic.ok === true && spaBasic.expandPrevented === true &&
        spaBasic.expandedOk === true && spaBasic.stayTopOk === true &&
        spaBasic.shrinkPrevented === true && spaBasic.shrunkOk === true,
      JSON.stringify(spaBasic && {
        expandPrevented: spaBasic.expandPrevented, expandedOk: spaBasic.expandedOk,
        stayTopOk: spaBasic.stayTopOk, shrinkPrevented: spaBasic.shrinkPrevented,
        shrunkOk: spaBasic.shrunkOk
      }));
    check('全 div SPA：方向键（ArrowDown 放大 / ArrowUp 缩回）与 Alt+滚轮同样可升降级容器选区',
      !!spaBasic && spaBasic.ok === true && spaBasic.arrowExpandPrevented === true &&
        spaBasic.arrowExpandedOk === true && spaBasic.arrowShrinkPrevented === true &&
        spaBasic.arrowShrunkOk === true && spaBasic.wheelExpandPrevented === true &&
        spaBasic.wheelExpandedOk === true && spaBasic.wheelShrinkPrevented === true &&
        spaBasic.wheelShrunkOk === true,
      JSON.stringify(spaBasic && {
        arrowExpandPrevented: spaBasic.arrowExpandPrevented, arrowExpandedOk: spaBasic.arrowExpandedOk,
        arrowShrinkPrevented: spaBasic.arrowShrinkPrevented, arrowShrunkOk: spaBasic.arrowShrunkOk,
        wheelExpandPrevented: spaBasic.wheelExpandPrevented, wheelExpandedOk: spaBasic.wheelExpandedOk,
        wheelShrinkPrevented: spaBasic.wheelShrinkPrevented, wheelShrunkOk: spaBasic.wheelShrunkOk
      }));

    const spaResetRaw = await spaPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var a = h.center('spa-a');
      await h.hover(a.x, a.y);
      h.press(']');
      await new Promise(function(r){ setTimeout(r, 50); });
      var expandedBeforeMove = h.matchesId('spa-card') && h.level() === 'container';
      var outside = h.center('spa-outside');
      await h.hover(outside.x, outside.y);
      var resetToOutside = h.matchesId('spa-outside') && h.level() === 'block';
      await h.hover(a.x, a.y);
      h.press(']');
      await new Promise(function(r){ setTimeout(r, 50); });
      var expandedAgain = h.matchesId('spa-card') && h.level() === 'container';
      await h.hover(5, a.y);
      var farBlankHidden = h.hidden();
      return JSON.stringify({
        ok: true,
        expandedBeforeMove: expandedBeforeMove,
        resetToOutside: resetToOutside,
        expandedAgain: expandedAgain,
        farBlankHidden: farBlankHidden
      });
    })()`);
    const spaReset = typeof spaResetRaw === 'string' && spaResetRaw.startsWith('{')
      ? JSON.parse(spaResetRaw) : null;
    check('全 div SPA：鼠标大幅移出放大后的容器自动重置（命中容器外块回到单块 / 远处留白隐藏）',
      !!spaReset && spaReset.ok === true && spaReset.expandedBeforeMove === true &&
        spaReset.resetToOutside === true && spaReset.expandedAgain === true &&
        spaReset.farBlankHidden === true,
      JSON.stringify(spaReset));

    const spaReqBeforeBtn = fixtureState.requests.length;
    const spaBtnRaw = await spaPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var a = h.center('spa-a');
      await h.hover(a.x, a.y);
      h.press(']');
      await new Promise(function(r){ setTimeout(r, 50); });
      var expanded = !h.hidden() && h.level() === 'container';
      var btn = h.center('spa-btn');
      var hitBtn = document.getElementById('spa-btn').contains(document.elementFromPoint(btn.x, btn.y));
      await h.hover(btn.x, btn.y);
      var btnHidden = h.hidden();
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: btn.x, clientY: btn.y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: btn.x, clientY: btn.y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: btn.x, clientY: btn.y }));
      return JSON.stringify({
        ok: true,
        expanded: expanded,
        hitBtn: hitBtn,
        btnHidden: btnHidden,
        pickerActive: !!document.querySelector('.ai-picker-overlay'),
        translations: document.querySelectorAll('.ai-translation').length,
        cardTranslated: document.getElementById('spa-card').hasAttribute('data-ai-translated')
      });
    })()`);
    const spaBtn = typeof spaBtnRaw === 'string' && spaBtnRaw.startsWith('{')
      ? JSON.parse(spaBtnRaw) : null;
    await sleep(350);
    check('全 div SPA：容器内禁区（button）悬停隐藏、点击立即退出且不翻译整个容器、零请求',
      !!spaBtn && spaBtn.ok === true && spaBtn.expanded === true && spaBtn.hitBtn === true &&
        spaBtn.btnHidden === true && spaBtn.pickerActive === false &&
        spaBtn.translations === 0 && spaBtn.cardTranslated === false &&
        fixtureState.requests.length === spaReqBeforeBtn,
      JSON.stringify({ btn: spaBtn, before: spaReqBeforeBtn, after: fixtureState.requests.length }));

    const spaBatchEntered = await enterPickerOn('/div-spa', swSessionForPicker);
    const spaBatchShown = await waitForOverlay(spaPage);
    check('全 div SPA：容器内按钮退出后可重新进入选段模式（批量翻译用例）',
      spaBatchEntered === 'sent' && spaBatchShown === true,
      JSON.stringify({ entered: spaBatchEntered, shown: spaBatchShown }));
    await sleep(150);
    const spaReqBeforeBatch = fixtureState.requests.length;
    const spaBatchClickRaw = await spaPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var a = document.getElementById('spa-a').getBoundingClientRect();
      await h.hover(Math.round(a.left + a.width / 2), Math.round(a.top + a.height / 2));
      h.press(']');
      await new Promise(function(r){ setTimeout(r, 50); });
      var card = document.getElementById('spa-card').getBoundingClientRect();
      var px = Math.round(card.left + 8), py = Math.round(card.top + 8);
      var paddingHit = document.elementFromPoint(px, py);
      await h.hover(px, py);
      var keptContainer = h.matchesId('spa-card') && h.level() === 'container';
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: px, clientY: py }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: px, clientY: py }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: px, clientY: py }));
      var toast = document.getElementById('ai-translate-toast');
      return JSON.stringify({
        ok: true,
        paddingHitCard: !!(paddingHit && (paddingHit.id === 'spa-card' || paddingHit.closest('#spa-card'))),
        keptContainer: keptContainer,
        toastText: toast ? String(toast.textContent || '') : '',
        pickerActive: !!document.querySelector('.ai-picker-overlay')
      });
    })()`);
    const spaBatchClick = typeof spaBatchClickRaw === 'string' && spaBatchClickRaw.startsWith('{')
      ? JSON.parse(spaBatchClickRaw) : null;
    let spaBatchDone = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const raw = await spaPage.evalInPage(`(function(){
        var card = document.getElementById('spa-card');
        var leafs = ['spa-a', 'spa-b', 'spa-c'].map(function(id){
          var el = document.getElementById(id);
          var next = el ? el.nextElementSibling : null;
          return {
            id: id,
            translated: el ? el.getAttribute('data-ai-translated') : null,
            inserted: !!(next && next.classList.contains('ai-translation')),
            text: next && next.classList.contains('ai-translation') ? String(next.textContent || '') : ''
          };
        });
        return JSON.stringify({
          translations: card.querySelectorAll('.ai-translation').length,
          leafs: leafs,
          cardTranslated: card.hasAttribute('data-ai-translated')
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.translations === 3) { spaBatchDone = parsed; break; }
      }
    }
    await sleep(300);
    const spaBatchNewReqs = fixtureState.requests.slice(spaReqBeforeBatch);
    const spaBatchTexts = spaBatchNewReqs.map((r) => r.text).sort();
    const spaExpectedTexts = [SPA_A, SPA_B, SPA_C].sort();
    check('全 div SPA：放大到容器后悬停容器内空白仍保持容器，点击批量翻译全部 3 个叶子块（请求 3 条）',
      !!spaBatchClick && spaBatchClick.ok === true && spaBatchClick.paddingHitCard === true &&
        spaBatchClick.keptContainer === true &&
        spaBatchClick.toastText.includes('正在翻译 3 个文本块') &&
        spaBatchClick.pickerActive === false &&
        !!spaBatchDone && spaBatchDone.translations === 3 &&
        spaBatchDone.cardTranslated === false &&
        spaBatchDone.leafs.every((l, idx) => l.translated === 'true' && l.inserted === true &&
          l.text.includes('[译]' + [SPA_A, SPA_B, SPA_C][idx])) &&
        spaBatchNewReqs.length === 3 &&
        JSON.stringify(spaBatchTexts) === JSON.stringify(spaExpectedTexts),
      JSON.stringify({ click: spaBatchClick, done: spaBatchDone, reqs: spaBatchTexts }));
    await cdp.send('Target.closeTarget', { targetId: spaPage.targetId });
    await sleep(300);

    // ==================== 4.3.7) 长页滚动对齐 + fixed 祖先卡片（issue #99） ====================
    const longPage = await openPickerPage('/long-page', { width: 1000, height: 900 });
    check('长页滚动：夹具页已加载且 page-translate 已注入',
      longPage.injected === true, String(longPage.injected));
    await installPickerProbe(longPage);
    await enterPickerOn('/long-page', swSessionForPicker);
    const longShown = await waitForOverlay(longPage);
    check('长页滚动：选段模式已生效（覆盖层存在）', longShown === true, String(longShown));
    await sleep(150);
    const longReqBefore = fixtureState.requests.length;
    const longScrollRaw = await longPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var a = document.getElementById('long-a').getBoundingClientRect();
      var b = document.getElementById('long-b').getBoundingClientRect();
      var x = Math.round(a.left + 60);
      var y = Math.round(a.top + a.height / 2);
      await h.hover(x, y);
      var beforeScrollOk = h.matchesId('long-a');
      var delta = Math.round((b.top + b.height / 2) - y);
      window.scrollBy(0, delta);
      await new Promise(function(r){ setTimeout(r, 300); });
      var afterScrollY = window.scrollY;
      var hitAfterScroll = document.elementFromPoint(x, y);
      var afterScrollOk = h.matchesId('long-b');
      var fixedPara = document.getElementById('fixed-para');
      var fr = fixedPara.getBoundingClientRect();
      await h.hover(Math.round(fr.left + fr.width / 2), Math.round(fr.top + fr.height / 2));
      var fixedBeforeOk = h.matchesId('fixed-para');
      var fixedTopBefore = fixedPara.getBoundingClientRect().top;
      window.scrollBy(0, 160);
      await new Promise(function(r){ setTimeout(r, 300); });
      var scrollY2 = window.scrollY;
      var fixedTopAfter = fixedPara.getBoundingClientRect().top;
      var fixedAfterOk = h.matchesId('fixed-para');
      return JSON.stringify({
        ok: true,
        beforeScrollOk: beforeScrollOk,
        afterScrollY: afterScrollY,
        hitAfterScrollB: !!(hitAfterScroll && hitAfterScroll.id === 'long-b'),
        afterScrollOk: afterScrollOk,
        fixedBeforeOk: fixedBeforeOk,
        fixedTopBefore: fixedTopBefore,
        fixedTopAfter: fixedTopAfter,
        scrollY2: scrollY2,
        fixedAfterOk: fixedAfterOk
      });
    })()`);
    const longScroll = typeof longScrollRaw === 'string' && longScrollRaw.startsWith('{')
      ? JSON.parse(longScrollRaw) : null;
    check('长页滚动：滚动后按最后指针重新命中，高亮框仍与目标块对齐（不留在旧文档位置）',
      !!longScroll && longScroll.ok === true && longScroll.beforeScrollOk === true &&
        longScroll.afterScrollY > 0 && longScroll.hitAfterScrollB === true &&
        longScroll.afterScrollOk === true,
      JSON.stringify(longScroll && {
        beforeScrollOk: longScroll.beforeScrollOk,
        afterScrollY: longScroll.afterScrollY,
        hitAfterScrollB: longScroll.hitAfterScrollB,
        afterScrollOk: longScroll.afterScrollOk
      }));
    check('长页滚动：fixed 祖先卡片内段落滚动后保持视口位置且高亮框持续对齐',
      !!longScroll && longScroll.ok === true && longScroll.fixedBeforeOk === true &&
        Math.abs(longScroll.fixedTopAfter - longScroll.fixedTopBefore) <= 1 &&
        longScroll.scrollY2 > longScroll.afterScrollY &&
        longScroll.fixedAfterOk === true,
      JSON.stringify(longScroll && {
        fixedBeforeOk: longScroll.fixedBeforeOk,
        fixedTopBefore: longScroll.fixedTopBefore,
        fixedTopAfter: longScroll.fixedTopAfter,
        scrollY2: longScroll.scrollY2,
        fixedAfterOk: longScroll.fixedAfterOk
      }));
    await sleep(200);
    check('长页滚动：滚动/悬停不产生任何翻译请求',
      fixtureState.requests.length === longReqBefore,
      `before=${longReqBefore} after=${fixtureState.requests.length}`);

    const longClickReqBefore = fixtureState.requests.length;
    await longPage.evalInPage(`(async function(){
      var h = window.__ptProbe;
      var p = document.getElementById('fixed-para');
      var r = p.getBoundingClientRect();
      var x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      await h.hover(x, y);
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return 'clicked';
    })()`);
    let longFixedDone = null;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const raw = await longPage.evalInPage(`(function(){
        var p = document.getElementById('fixed-para');
        var next = p ? p.nextElementSibling : null;
        return JSON.stringify({
          inserted: !!(next && next.classList.contains('ai-translation')),
          text: next && next.classList.contains('ai-translation') ? String(next.textContent || '') : '',
          translated: p ? p.getAttribute('data-ai-translated') : null,
          pickerActive: !!document.querySelector('.ai-picker-overlay')
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.inserted) { longFixedDone = parsed; break; }
      }
    }
    const longNewReqs = fixtureState.requests.slice(longClickReqBefore);
    check('长页滚动：点击 fixed 卡片段落翻译该段并退出（请求 1 条）',
      !!longFixedDone && longFixedDone.inserted === true &&
        String(longFixedDone.text).includes('[译]' + FIXED_PARA) &&
        longFixedDone.translated === 'true' && longFixedDone.pickerActive === false &&
        longNewReqs.length === 1 && longNewReqs[0].text === FIXED_PARA,
      JSON.stringify({ done: longFixedDone, reqs: longNewReqs.map((r) => r.text) }));
    await cdp.send('Target.closeTarget', { targetId: longPage.targetId });
    await sleep(300);

    // ==================== 4.3.9) FAB 菜单交互 + picker 守卫（原 interaction-guards 源码守卫 → e2e） ====================
    const setShowFabViaSw = async (value) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `chrome.storage.sync.set({ showPageTranslateFab: ${value} }).then(function(){ return 'ok'; })`,
        returnByValue: true,
        awaitPromise: true,
      }, swSessionForPicker);
      return res.result?.result?.value;
    };
    check('FAB：开启 showPageTranslateFab 配置', (await setShowFabViaSw(true)) === 'ok');
    const fabPage = await openPickerPage('/interactions');
    check('FAB：夹具页已加载且 page-translate 已注入',
      fabPage.injected === true, String(fabPage.injected));
    let fabReady = false;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      if ((await fabPage.evalInPage(`!!document.querySelector('.ai-translate-fab')`)) === true) {
        fabReady = true;
        break;
      }
    }
    check('FAB：配置开启后页面出现悬浮按钮', fabReady === true, String(fabReady));
    const fabMenuRaw = await fabPage.evalInPage(`(async function(){
      function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
      var fab = document.querySelector('.ai-translate-fab');
      if (!fab) return JSON.stringify({ ok: false, reason: 'NO_FAB' });
      var closeBtn = fab.querySelector('.ai-translate-fab-close');
      var cs = closeBtn ? getComputedStyle(closeBtn) : null;
      var closeSize = cs ? { w: parseFloat(cs.width), h: parseFloat(cs.height) } : null;
      fab.click();
      await sleep(20);
      var menu = document.querySelector('.ai-fab-menu');
      var labels = menu ? [].map.call(menu.querySelectorAll('.ai-fab-menu-label'), function(el){ return el.textContent; }) : [];
      var openedByClick = !!menu && menu.querySelectorAll('.ai-fab-menu-item').length >= 3;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await sleep(20);
      var closedByEsc = !document.querySelector('.ai-fab-menu');
      fab.click();
      await sleep(20);
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      await sleep(20);
      var closedByOutside = !document.querySelector('.ai-fab-menu');
      return JSON.stringify({
        ok: true, closeSize: closeSize, openedByClick: openedByClick, labels: labels,
        closedByEsc: closedByEsc, closedByOutside: closedByOutside
      });
    })()`);
    const fabMenu = typeof fabMenuRaw === 'string' && fabMenuRaw.startsWith('{')
      ? JSON.parse(fabMenuRaw) : null;
    check('FAB：点击打开菜单（含整页/文本选区/图片选区），Esc 与点击外部均可关闭',
      !!fabMenu && fabMenu.ok === true && fabMenu.openedByClick === true &&
        fabMenu.labels.includes('翻译整页') &&
        fabMenu.labels.includes('文本选区翻译') &&
        fabMenu.labels.includes('图片选区翻译') &&
        fabMenu.closedByEsc === true && fabMenu.closedByOutside === true,
      JSON.stringify(fabMenu));
    check('FAB：关闭按钮可点击区域 ≥24px',
      !!fabMenu && !!fabMenu.closeSize &&
        fabMenu.closeSize.w >= 24 && fabMenu.closeSize.h >= 24,
      JSON.stringify(fabMenu && fabMenu.closeSize));

    // picker 激活时点击 FAB/菜单/toast 不算点空白；关闭 FAB 连带清理菜单且不退出 picker；点页面空白才退出
    await enterPickerOn('/interactions', swSessionForPicker);
    let fabPickerShown = false;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if ((await fabPage.evalInPage(`!!document.querySelector('.ai-picker-overlay')`)) === true) {
        fabPickerShown = true;
        break;
      }
    }
    const fabGuardRaw = await fabPage.evalInPage(`(async function(){
      function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
      var fab = document.querySelector('.ai-translate-fab');
      if (!fab) return JSON.stringify({ ok: false, reason: 'NO_FAB' });
      fab.click();
      await sleep(20);
      var menuWhilePicker = !!document.querySelector('.ai-fab-menu');
      var activeAfterFabClick = !!document.querySelector('.ai-picker-overlay');
      var toast = document.getElementById('ai-translate-toast');
      if (toast) {
        toast.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        toast.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
      var activeAfterToast = !!document.querySelector('.ai-picker-overlay');
      var closeBtn = fab.querySelector('.ai-translate-fab-close');
      closeBtn.click();
      await sleep(20);
      var fabRemoved = !document.querySelector('.ai-translate-fab');
      var menuCleaned = !document.querySelector('.ai-fab-menu');
      var activeAfterCloseFab = !!document.querySelector('.ai-picker-overlay');
      var x = 12, y = window.innerHeight - 12;
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({
        ok: true,
        activeAfterFabClick: activeAfterFabClick,
        menuWhilePicker: menuWhilePicker,
        activeAfterToast: activeAfterToast,
        fabRemoved: fabRemoved,
        menuCleaned: menuCleaned,
        activeAfterCloseFab: activeAfterCloseFab,
        activeAfterBlankClick: !!document.querySelector('.ai-picker-overlay')
      });
    })()`);
    const fabGuard = typeof fabGuardRaw === 'string' && fabGuardRaw.startsWith('{')
      ? JSON.parse(fabGuardRaw) : null;
    check('FAB + picker 守卫：点击 FAB/菜单/toast 不退出 picker，关闭 FAB 连带清菜单，点空白退出',
      fabPickerShown === true && !!fabGuard && fabGuard.ok === true &&
        fabGuard.activeAfterFabClick === true && fabGuard.menuWhilePicker === true &&
        fabGuard.activeAfterToast === true && fabGuard.fabRemoved === true &&
        fabGuard.menuCleaned === true && fabGuard.activeAfterCloseFab === true &&
        fabGuard.activeAfterBlankClick === false,
      JSON.stringify(fabGuard));
    await cdp.send('Target.closeTarget', { targetId: fabPage.targetId });
    check('FAB：恢复 showPageTranslateFab 默认关闭配置', (await setShowFabViaSw(false)) === 'ok');
    await sleep(300);

    // 恢复「预翻译」开关（后续侧边栏/PDF 用例沿用默认配置）
    check('恢复「预翻译」开关（GitHub / 通用页 / SPA / 长页用例结束）',
      (await setPrefetchViaSw(true)) === 'ok');
    await sleep(300);


    // ==================== 4.4) 侧边栏流式（spec #72「侧边栏流式」） ====================
    // 侧边栏页当普通标签页打开（与既有 PDF viewer 用例同一手法）：sidepanel.html 不依赖
    // chrome.sidePanel，流式只走 chrome.runtime 长连接，所以在普通标签页里跑的就是真实代码路径。
    // 视口按真实侧边栏尺寸模拟（420×900），「结果区限高内滚」的场景才会真的出现。
    const spTarget = await cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/sidepanel.html` });
    const spSession = (await cdp.send('Target.attachToTarget', { targetId: spTarget.result.targetId, flatten: true })).result.sessionId;
    await cdp.send('Emulation.setDeviceMetricsOverride',
      { width: 420, height: 900, deviceScaleFactor: 1, mobile: false }, spSession);
    await cdp.send('Runtime.enable', {}, spSession);
    const spEval = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, spSession);
      if (res.result?.exceptionDetails) {
        return `EXCEPTION: ${res.result.exceptionDetails.exception?.description?.slice(0, 200)}`;
      }
      return res.result?.result?.value;
    };
    // 等 init() 跑完（引擎指示器由配置异步渲染，基线坐标必须在它落位之后再取）
    let spReady = false;
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      const raw = await spEval(`JSON.stringify({
        input: !!document.getElementById('inputText'),
        button: !!document.getElementById('btnTranslate'),
        engine: !!document.getElementById('engineIndicator') &&
          document.getElementById('engineIndicator').hidden === false,
      })`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const state = JSON.parse(raw);
        if (state.input && state.button && state.engine) {
          spReady = true;
          break;
        }
      }
    }
    check('侧边栏流式：sidepanel.html 可作为普通标签页运行（输入框/按钮/引擎指示器就绪）',
      spReady === true, String(spReady));

    // 探针：在页面内用 MutationObserver 记「首个增量进入结果区的时刻」与「完成时刻」，
    // 并在每次增量渲染时快照输入框与「翻译」按钮的屏幕坐标（坐标漂移必须能被抓到）。
    const SP_STREAM_EXPECTED = '[译]' + SIDEPANEL_TEXT;
    const installPanelProbe = () => spEval(`(function(){
      if (window.__spProbe && window.__spProbe.observer) window.__spProbe.observer.disconnect();
      var resultArea = document.getElementById('resultArea');
      var resultText = document.getElementById('resultText');
      var input = document.getElementById('inputText');
      var button = document.getElementById('btnTranslate');
      function rectOf(el) {
        var r = el.getBoundingClientRect();
        return [Math.round(r.left * 100) / 100, Math.round(r.top * 100) / 100,
          Math.round(r.width * 100) / 100, Math.round(r.height * 100) / 100];
      }
      var probe = window.__spProbe = {
        expected: '', first: 0, firstLen: 0, complete: 0, finalText: '',
        updates: 0, seen: [], rects: [], baseline: { input: rectOf(input), button: rectOf(button) },
        streamingRenders: 0, streamMaxHeight: '', busyDuringGrowth: null
      };
      var mo = new MutationObserver(function(){
        var text = resultText.textContent || '';
        if (!text) return;
        probe.updates++;
        probe.seen.push(text.length);
        if (!probe.first) {
          probe.first = performance.now();
          probe.firstLen = text.length;
        }
        var streaming = resultArea.classList.contains('sp-result-streaming');
        if (streaming) {
          probe.streamingRenders++;
          if (!probe.streamMaxHeight) probe.streamMaxHeight = getComputedStyle(resultArea).maxHeight;
          if (probe.busyDuringGrowth === null) {
            probe.busyDuringGrowth = resultText.getAttribute('aria-busy');
          }
          probe.rects.push({ len: text.length, input: rectOf(input), button: rectOf(button) });
        }
        if (probe.expected && text === probe.expected && !streaming && !probe.complete) {
          probe.complete = performance.now();
          probe.finalText = text;
        }
      });
      mo.observe(resultText, { childList: true, characterData: true, subtree: true });
      probe.observer = mo;
      return 'ok';
    })()`);
    const readPanelProbe = async () => {
      const raw = await spEval('JSON.stringify(window.__spProbe || null)');
      if (typeof raw !== 'string' || raw[0] !== '{') return null;
      return JSON.parse(raw);
    };

    const spProbeInstalled = await installPanelProbe();
    check('侧边栏流式：页面内探针已安装', spProbeInstalled === 'ok', String(spProbeInstalled));
    await spEval(`(function(){
      window.__spProbe.expected = ${JSON.stringify(SP_STREAM_EXPECTED)};
      return 'ok';
    })()`);
    const spRequestsBefore = requestsFor(SIDEPANEL_TEXT).length;
    const spClickRaw = await spEval(`(function(){
      var input = document.getElementById('inputText');
      var button = document.getElementById('btnTranslate');
      input.value = ${JSON.stringify(SIDEPANEL_TEXT)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      button.click();
      return 'clicked';
    })()`);
    check('侧边栏流式：输入带 [stream] 标记的文本并点了「翻译」', spClickRaw === 'clicked', String(spClickRaw));
    let spProbe = null;
    for (let i = 0; i < 160; i++) {
      await sleep(50);
      spProbe = await readPanelProbe();
      if (spProbe && spProbe.complete) break;
    }
    // 规格 #72：流式首个增量必须早于完成进入结果区（首个增量本身仍是不完整文本）
    check('侧边栏流式：首个增量进入结果区的时刻早于完成（首段可见时不完整）',
      !!spProbe && spProbe.first > 0 && spProbe.complete > 0 &&
        spProbe.first < spProbe.complete &&
        spProbe.firstLen > 0 && spProbe.firstLen < SP_STREAM_EXPECTED.length,
      JSON.stringify(spProbe && {
        firstMs: Math.round(spProbe.first),
        completeMs: Math.round(spProbe.complete),
        firstLen: spProbe.firstLen,
        expectedLen: SP_STREAM_EXPECTED.length,
        updates: spProbe.updates,
      }));
    if (spProbe && spProbe.first > 0) {
      console.log(`  · 侧边栏流式时序：首增量 ${Math.round(spProbe.first)}ms / 完成 ` +
        `${Math.round(spProbe.complete)}ms（首段 ${spProbe.firstLen}/${SP_STREAM_EXPECTED.length} 字符，` +
        `${spProbe.updates} 次渲染）`);
    }
    // 规格 #72：流式增长期间输入框与「翻译」按钮的屏幕坐标不变（结果区自己内滚，不推挤上方控件）
    const rectsStable = !!spProbe && spProbe.rects.length > 0 && spProbe.rects.every((r) =>
      JSON.stringify(r.input) === JSON.stringify(spProbe.baseline.input) &&
      JSON.stringify(r.button) === JSON.stringify(spProbe.baseline.button));
    check('侧边栏流式：增长期间输入框与「翻译」按钮的屏幕坐标不变（getBoundingClientRect 前后一致）',
      rectsStable === true,
      JSON.stringify(spProbe && { baseline: spProbe.baseline, samples: spProbe.rects.slice(0, 3) }));
    // 规格 #72：增长期间结果区限高内滚（sp-result-streaming 生效时 max-height 不是 none）
    check('侧边栏流式：增长期间结果区处于限高内滚状态（sp-result-streaming + 有限 max-height）',
      !!spProbe && spProbe.streamingRenders > 0 && spProbe.streamMaxHeight !== 'none' &&
        spProbe.busyDuringGrowth === 'true',
      JSON.stringify(spProbe && {
        streamingRenders: spProbe.streamingRenders,
        maxHeight: spProbe.streamMaxHeight,
        busy: spProbe.busyDuringGrowth,
      }));
    // 规格 #72：完成后流式类被移除、结果区恢复自然高度（长译文不被裁切）
    const spFinal = await spEval(`(function(){
      var area = document.getElementById('resultArea');
      var text = document.getElementById('resultText');
      var areaStyle = getComputedStyle(area);
      var textStyle = getComputedStyle(text);
      return JSON.stringify({
        streamingClass: area.classList.contains('sp-result-streaming'),
        maxHeight: areaStyle.maxHeight,
        overflow: areaStyle.overflow,
        busy: text.getAttribute('aria-busy'),
        clipped: text.scrollHeight - text.clientHeight,
        textOverflowY: textStyle.overflowY,
        text: text.textContent || '',
      });
    })()`);
    const spFinalState = typeof spFinal === 'string' && spFinal.startsWith('{') ? JSON.parse(spFinal) : null;
    check('侧边栏流式：完成后移除流式类并恢复自然高度（max-height:none、不被裁切、解除忙碌）',
      !!spFinalState && spFinalState.streamingClass === false &&
        spFinalState.maxHeight === 'none' && spFinalState.overflow !== 'hidden' &&
        spFinalState.busy === null && spFinalState.clipped <= 1,
      JSON.stringify(spFinalState && {
        streamingClass: spFinalState.streamingClass,
        maxHeight: spFinalState.maxHeight,
        overflow: spFinalState.overflow,
        busy: spFinalState.busy,
        clipped: spFinalState.clipped,
      }));
    check('侧边栏流式：完成文本与网关返回的完整译文逐字一致',
      !!spProbe && spProbe.finalText === SP_STREAM_EXPECTED &&
        !!spFinalState && spFinalState.text === SP_STREAM_EXPECTED,
      String(spProbe && spProbe.finalText).slice(0, 120));
    // 走的是长连接流式路径（不是降级到一次性通道）：请求体确实带 stream:true 且只发了一次
    check('侧边栏流式：请求走真实 SSE 流式路径且只发一次（未降级为一次性通道）',
      requestsFor(SIDEPANEL_TEXT).length === spRequestsBefore + 1 &&
        (lastRequestFor(SIDEPANEL_TEXT) || {}).stream === true,
      JSON.stringify({
        requests: requestsFor(SIDEPANEL_TEXT).length - spRequestsBefore,
        stream: (lastRequestFor(SIDEPANEL_TEXT) || {}).stream,
      }));
    await cdp.send('Target.closeTarget', { targetId: spTarget.result.targetId });

    // ==================== 4.4.1) 侧边栏边界路径（ticket #93） ====================
    // 真实 Chrome 里用可控 port / 挂起配置 Promise 驱动 sidepanel.js：
    //  - 配置未落定前首屏不得显示「已降级」
    //  - delta 后紧接 error（合并窗口未触发）保留半截并恢复自然高度/解除忙碌
    //  - 点击历史条目通知后台 cancel 在途请求，迟到 delta/done 不覆盖历史译文
    const spEdgeBootstrap = `(function(){
      window.__e2eBootstrapError = '';
      function override(obj, prop, fn){
        try {
          obj[prop] = fn;
          if (obj[prop] === fn) return;
          throw new Error('assignment did not stick');
        } catch (e1) {
          try {
            Object.defineProperty(obj, prop, { configurable: true, writable: true, value: fn });
            if (obj[prop] === fn) return;
            throw new Error('defineProperty did not stick');
          } catch (e2) {
            window.__e2eBootstrapError += prop + ': ' + (e1.message || e1) + ' / ' + (e2.message || e2) + '; ';
          }
        }
      }
      var msgListeners = [];
      var discListeners = [];
      window.__e2ePort = {
        posted: [],
        emit: function(msg){
          var list = msgListeners.slice();
          for (var i = 0; i < list.length; i++) list[i](msg);
        }
      };
      try {
        override(chrome.runtime, 'connect', function(info){
          return {
            name: info && info.name,
            onMessage: { addListener: function(fn){ msgListeners.push(fn); } },
            onDisconnect: { addListener: function(fn){ discListeners.push(fn); } },
            postMessage: function(msg){ window.__e2ePort.posted.push(JSON.parse(JSON.stringify(msg))); },
            disconnect: function(){}
          };
        });
      } catch (e) { window.__e2eBootstrapError += 'connect-outer: ' + (e.message || e) + '; '; }
      var origGet = chrome.storage.sync.get.bind(chrome.storage.sync);
      window.__e2eConfig = { requested: false, resolve: null };
      try {
        override(chrome.storage.sync, 'get', function(defaults, callback){
          if (defaults && typeof defaults === 'object' &&
              Object.prototype.hasOwnProperty.call(defaults, 'apiKey')) {
            window.__e2eConfig.requested = true;
            return new Promise(function(resolve){
              window.__e2eConfig.resolve = function(){
                return origGet(defaults).then(function(result){
                  if (typeof callback === 'function') callback(result);
                  resolve(result);
                  return result;
                });
              };
            });
          }
          return origGet.apply(chrome.storage.sync, arguments);
        });
      } catch (e) { window.__e2eBootstrapError += 'storage-outer: ' + (e.message || e) + '; '; }
      window.__engineHistory = [];
      document.addEventListener('DOMContentLoaded', function(){
        var el = document.getElementById('engineIndicator');
        if (!el) return;
        function snap(){
          window.__engineHistory.push({
            hidden: el.hidden,
            text: el.textContent || '',
            mode: el.dataset.mode === undefined ? null : el.dataset.mode
          });
        }
        snap();
        new MutationObserver(snap).observe(el, {
          attributes: true, attributeFilter: ['hidden', 'data-mode'],
          childList: true, characterData: true, subtree: true
        });
      });
    })();`;
    const spEdgeTarget = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const spEdgeSession = (await cdp.send('Target.attachToTarget', {
      targetId: spEdgeTarget.result.targetId, flatten: true,
    })).result.sessionId;
    await cdp.send('Page.enable', {}, spEdgeSession);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: spEdgeBootstrap }, spEdgeSession);
    await cdp.send('Emulation.setDeviceMetricsOverride',
      { width: 420, height: 900, deviceScaleFactor: 1, mobile: false }, spEdgeSession);
    await cdp.send('Runtime.enable', {}, spEdgeSession);
    await cdp.send('Page.navigate', {
      url: `chrome-extension://${extId}/sidepanel.html`,
    }, spEdgeSession);
    const spEdgeEval = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true,
      }, spEdgeSession);
      if (res.result?.exceptionDetails) {
        return `EXCEPTION: ${res.result.exceptionDetails.exception?.description?.slice(0, 300)}`;
      }
      return res.result?.result?.value;
    };
    let spEdgePending = null;
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      const raw = await spEdgeEval(`(function(){
        var ind = document.getElementById('engineIndicator');
        return JSON.stringify({
          requested: !!(window.__e2eConfig && window.__e2eConfig.requested),
          hasInput: !!document.getElementById('inputText'),
          hasButton: !!document.getElementById('btnTranslate'),
          hidden: ind ? ind.hidden : null,
          text: ind ? (ind.textContent || '') : '',
          mode: ind && ind.dataset.mode !== undefined ? ind.dataset.mode : null,
          history: window.__engineHistory || [],
          bootError: window.__e2eBootstrapError || ''
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        spEdgePending = JSON.parse(raw);
        if (spEdgePending.requested && spEdgePending.hasInput && spEdgePending.hasButton) break;
      }
    }
    check('侧边栏首屏：配置 Promise 未落定时引擎指示器保持隐藏、不显示「已降级」',
      !!spEdgePending && spEdgePending.requested === true && spEdgePending.hasInput === true &&
        spEdgePending.hidden === true && !/已降级/.test(String(spEdgePending.text)) &&
        spEdgePending.mode === null &&
        !spEdgePending.history.some((h) => !h.hidden && /已降级/.test(h.text)),
      JSON.stringify(spEdgePending));
    await spEdgeEval(`(function(){
      if (window.__e2eConfig && typeof window.__e2eConfig.resolve === 'function') {
        window.__e2eConfig.resolve();
      }
      return 'ok';
    })()`);
    let spEdgeResolved = null;
    for (let i = 0; i < 40; i++) {
      await sleep(80);
      const raw = await spEdgeEval(`(function(){
        var ind = document.getElementById('engineIndicator');
        return JSON.stringify({
          hidden: ind ? ind.hidden : null,
          text: ind ? (ind.textContent || '') : '',
          mode: ind && ind.dataset.mode !== undefined ? ind.dataset.mode : null,
          history: window.__engineHistory || []
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        spEdgeResolved = JSON.parse(raw);
        if (spEdgeResolved.hidden === false && spEdgeResolved.mode === 'remote') break;
      }
    }
    check('侧边栏首屏：配置落定后只显示正确远程状态，全程未闪现「已降级」',
      !!spEdgeResolved && spEdgeResolved.hidden === false &&
        spEdgeResolved.mode === 'remote' &&
        /远程 · deepseek-flash/.test(String(spEdgeResolved.text)) &&
        !spEdgeResolved.history.some((h) => /已降级/.test(String(h.text))),
      JSON.stringify(spEdgeResolved));

    // delta 后紧接 error（50ms 合并窗口内未落 DOM）：半截必须保留并解除流式态
    const spEdgeStart = await spEdgeEval(`(function(){
      var input = document.getElementById('inputText');
      input.value = 'delta-error probe';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnTranslate').click();
      return 'clicked';
    })()`);
    check('侧边栏错误路径：已发起一次翻译', spEdgeStart === 'clicked', String(spEdgeStart));
    let spEdgeTranslateReq = null;
    for (let i = 0; i < 40; i++) {
      await sleep(50);
      const raw = await spEdgeEval(`JSON.stringify((window.__e2ePort.posted || []).filter(function(m){
        return m.type === 'translate';
      }))`);
      if (typeof raw === 'string' && raw.startsWith('[')) {
        const list = JSON.parse(raw);
        if (list.length > 0) { spEdgeTranslateReq = list[list.length - 1]; break; }
      }
    }
    check('侧边栏错误路径：后台端口收到 translate 请求', !!spEdgeTranslateReq && !!spEdgeTranslateReq.requestId,
      JSON.stringify(spEdgeTranslateReq));
    const spDeltaErrorRaw = await spEdgeEval(`(function(){
      var reqId = ${JSON.stringify(spEdgeTranslateReq ? spEdgeTranslateReq.requestId : '')};
      window.__e2ePort.emit({ type: 'delta', requestId: reqId, delta: 'BUFFERED_PARTIAL' });
      window.__e2ePort.emit({ type: 'error', requestId: reqId, error: 'NETWORK_DROP' });
      return 'emitted';
    })()`);
    check('侧边栏错误路径：同一任务内先 delta 再 error（合并窗口未触发）',
      spDeltaErrorRaw === 'emitted', String(spDeltaErrorRaw));
    await sleep(150);
    const spDeltaErrorRawState = await spEdgeEval(`(function(){
      var area = document.getElementById('resultArea');
      var text = document.getElementById('resultText');
      var err = document.getElementById('errorMsg');
      var load = document.getElementById('loadingIndicator');
      return JSON.stringify({
        resultHidden: area.hidden,
        text: text.textContent || '',
        errorHidden: err.hidden,
        errorText: err.textContent || '',
        streamingClass: area.classList.contains('sp-result-streaming'),
        maxHeight: getComputedStyle(area).maxHeight,
        busy: text.getAttribute('aria-busy'),
        loadingHidden: load.hidden
      });
    })()`);
    const spDeltaErrorState = typeof spDeltaErrorRawState === 'string' && spDeltaErrorRawState.startsWith('{')
      ? JSON.parse(spDeltaErrorRawState) : null;
    check('侧边栏错误路径：50ms 窗口内缓冲增量被保留、错误条可见并恢复自然高度/解除忙碌',
      !!spDeltaErrorState && spDeltaErrorState.resultHidden === false &&
        spDeltaErrorState.text === 'BUFFERED_PARTIAL' &&
        spDeltaErrorState.errorHidden === false &&
        String(spDeltaErrorState.errorText).includes('NETWORK_DROP') &&
        spDeltaErrorState.streamingClass === false &&
        spDeltaErrorState.maxHeight === 'none' &&
        spDeltaErrorState.busy === null &&
        spDeltaErrorState.loadingHidden === true,
      JSON.stringify(spDeltaErrorState));

    // 点击历史条目：取消在途请求（端口 cancel），迟到 delta/done 不覆盖历史译文
    await spEdgeEval(`(function(){
      var input = document.getElementById('inputText');
      input.value = 'history cancel source';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnTranslate').click();
      return 'clicked';
    })()`);
    let spEdgeReq2 = null;
    for (let i = 0; i < 40; i++) {
      await sleep(50);
      const raw = await spEdgeEval(`JSON.stringify((window.__e2ePort.posted || []).filter(function(m){
        return m.type === 'translate';
      }))`);
      if (typeof raw === 'string' && raw.startsWith('[')) {
        const list = JSON.parse(raw);
        if (list.length >= 2) { spEdgeReq2 = list[list.length - 1]; break; }
      }
    }
    check('侧边栏历史回填：第二条在途翻译已发出', !!spEdgeReq2 && !!spEdgeReq2.requestId,
      JSON.stringify(spEdgeReq2));
    await spEdgeEval(`(function(){
      var reqId = ${JSON.stringify(spEdgeReq2 ? spEdgeReq2.requestId : '')};
      window.__e2ePort.emit({ type: 'delta', requestId: reqId, delta: 'OLD_PARTIAL' });
      localStorage.setItem('sidepanel_history', JSON.stringify([
        { source: 'old history source', target: 'HISTORY_TARGET', mode: 'local', time: Date.now() }
      ]));
      return 'seeded';
    })()`);
    await sleep(120); // 越过 50ms 合并窗口，确认流式高度/忙碌态已生效
    const spBeforeHistoryClick = await spEdgeEval(`(function(){
      var area = document.getElementById('resultArea');
      var text = document.getElementById('resultText');
      document.getElementById('btnShowHistory').click();
      var items = document.querySelectorAll('.sp-history-item');
      return JSON.stringify({
        streaming: area.classList.contains('sp-result-streaming'),
        maxHeight: getComputedStyle(area).maxHeight,
        busy: text.getAttribute('aria-busy'),
        text: text.textContent || '',
        items: items.length
      });
    })()`);
    const spBeforeHistory = typeof spBeforeHistoryClick === 'string' && spBeforeHistoryClick.startsWith('{')
      ? JSON.parse(spBeforeHistoryClick) : null;
    check('侧边栏历史回填：前置流式态生效且历史条目可点击',
      !!spBeforeHistory && spBeforeHistory.streaming === true &&
        spBeforeHistory.maxHeight !== 'none' && spBeforeHistory.busy === 'true' &&
        spBeforeHistory.text === 'OLD_PARTIAL' && spBeforeHistory.items === 1,
      JSON.stringify(spBeforeHistory));
    await spEdgeEval(`(function(){
      var item = document.querySelector('.sp-history-item');
      if (item) item.click();
      return 'clicked';
    })()`);
    await sleep(100);
    const spAfterHistoryClick = await spEdgeEval(`(function(){
      var area = document.getElementById('resultArea');
      var text = document.getElementById('resultText');
      var err = document.getElementById('errorMsg');
      var load = document.getElementById('loadingIndicator');
      var btn = document.getElementById('btnTranslate');
      return JSON.stringify({
        text: text.textContent || '',
        resultHidden: area.hidden,
        streaming: area.classList.contains('sp-result-streaming'),
        maxHeight: getComputedStyle(area).maxHeight,
        busy: text.getAttribute('aria-busy'),
        loadingHidden: load.hidden,
        btnDisabled: btn.disabled,
        errorHidden: err.hidden,
        posted: window.__e2ePort.posted || []
      });
    })()`);
    const spAfterHistory = typeof spAfterHistoryClick === 'string' && spAfterHistoryClick.startsWith('{')
      ? JSON.parse(spAfterHistoryClick) : null;
    const spCancelForReq2 = spAfterHistory && Array.isArray(spAfterHistory.posted)
      ? spAfterHistory.posted.filter((m) => m.type === 'cancel' &&
          m.requestId === (spEdgeReq2 && spEdgeReq2.requestId)) : [];
    check('侧边栏历史回填：点击历史条目取消在途请求（端口 cancel）并清理流式态/显示历史译文',
      !!spAfterHistory && spCancelForReq2.length === 1 &&
        spAfterHistory.text === 'HISTORY_TARGET' &&
        spAfterHistory.resultHidden === false &&
        spAfterHistory.streaming === false &&
        spAfterHistory.maxHeight === 'none' &&
        spAfterHistory.busy === null &&
        spAfterHistory.loadingHidden === true &&
        spAfterHistory.btnDisabled === false &&
        spAfterHistory.errorHidden === true,
      JSON.stringify({ cancel: spCancelForReq2, state: spAfterHistory && {
        text: spAfterHistory.text, streaming: spAfterHistory.streaming,
        maxHeight: spAfterHistory.maxHeight, busy: spAfterHistory.busy,
        loadingHidden: spAfterHistory.loadingHidden, btnDisabled: spAfterHistory.btnDisabled,
        errorHidden: spAfterHistory.errorHidden, resultHidden: spAfterHistory.resultHidden,
      } }));
    await spEdgeEval(`(function(){
      var reqId = ${JSON.stringify(spEdgeReq2 ? spEdgeReq2.requestId : '')};
      window.__e2ePort.emit({ type: 'delta', requestId: reqId, delta: 'LATE_DELTA' });
      return 'delta-sent';
    })()`);
    await sleep(120);
    await spEdgeEval(`(function(){
      var reqId = ${JSON.stringify(spEdgeReq2 ? spEdgeReq2.requestId : '')};
      window.__e2ePort.emit({ type: 'done', requestId: reqId, translation: 'LATE_DONE', mode: 'remote' });
      return 'done-sent';
    })()`);
    await sleep(120);
    const spAfterLate = await spEdgeEval(`(function(){
      var text = document.getElementById('resultText');
      var area = document.getElementById('resultArea');
      return JSON.stringify({
        text: text.textContent || '',
        streaming: area.classList.contains('sp-result-streaming'),
        history: JSON.parse(localStorage.getItem('sidepanel_history') || '[]')
      });
    })()`);
    const spLateState = typeof spAfterLate === 'string' && spAfterLate.startsWith('{')
      ? JSON.parse(spAfterLate) : null;
    check('侧边栏历史回填：迟到 delta/done 不覆盖历史译文、不写回历史记录',
      !!spLateState && spLateState.text === 'HISTORY_TARGET' &&
        spLateState.streaming === false &&
        Array.isArray(spLateState.history) && spLateState.history.length === 1 &&
        spLateState.history[0].target === 'HISTORY_TARGET',
      JSON.stringify(spLateState));
    await cdp.send('Target.closeTarget', { targetId: spEdgeTarget.result.targetId });

    // ==================== 4.5) 区块骨架：译文到达前可见，到达后一次性插入（spec #72） ====================
    // 真实浏览器断言（tests/pending-skeleton.test.js 只是源码正则守卫，证明不了运行时行为）。
    // 夹具块 194 码点 > 预取门槛 → 进入选段模式不预取它，点击必然走真实请求；
    // [delay] 让响应压 2 秒，骨架"在译文到达之前"就有了独立的观测窗口。
    const skelPage = await openPickerPage('/skeleton');
    check('区块骨架：夹具页已加载且 page-translate 已注入',
      skelPage.injected === true, String(skelPage.injected));
    /** 一次性插入探针：记录 .ai-translation 每次变化时最后节点的可见文本长度（逐字符增长会留下多个长度） */
    const installInsertionProbe = (evalFn, selector) => evalFn(`(function(){
      if (window.__insertionProbe && window.__insertionProbe.observer) {
        window.__insertionProbe.observer.disconnect();
      }
      var probe = window.__insertionProbe = { selector: ${JSON.stringify(selector)}, lengths: [], events: 0 };
      var mo = new MutationObserver(function(){
        var nodes = document.querySelectorAll(probe.selector);
        if (!nodes.length) return;
        probe.events++;
        probe.lengths.push((nodes[nodes.length - 1].textContent || '').length);
      });
      mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      probe.observer = mo;
      return 'ok';
    })()`);
    const readInsertionProbe = async (evalFn) => {
      const raw = await evalFn('JSON.stringify(window.__insertionProbe || null)');
      if (typeof raw !== 'string' || raw[0] !== '{') return null;
      return JSON.parse(raw);
    };
    const skelProbeInstalled = await installInsertionProbe(skelPage.evalInPage, '.ai-translation');
    check('区块骨架：一次性插入探针已安装', skelProbeInstalled === 'ok', String(skelProbeInstalled));
    await enterPickerOn('/skeleton', swSessionForPicker);
    let skelPickerShown = false;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if ((await skelPage.evalInPage(`!!document.querySelector('.ai-picker-overlay')`)) === true) {
        skelPickerShown = true;
        break;
      }
    }
    check('区块骨架：选段模式已生效（覆盖层存在）', skelPickerShown === true, String(skelPickerShown));
    check('区块骨架：进入选段模式后该块没有被预取（超过 100 码点），点击必然走真实请求',
      requestsFor(SKELETON_TEXT).length === 0, `requests=${requestsFor(SKELETON_TEXT).length}`);

    const skelClickRaw = await skelPage.evalInPage(`(function(){
      var el = document.getElementById('sk-block');
      if (!el) return JSON.stringify({ ok: false, reason: 'NO_BLOCK' });
      var r = el.getBoundingClientRect();
      var x = Math.round(r.left + 24);
      var y = Math.round(r.top + Math.min(12, r.height / 2));
      var before = document.querySelectorAll('.ai-translation').length;
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      var cs = getComputedStyle(el);
      return JSON.stringify({
        ok: true,
        pending: el.getAttribute('data-ai-translated'),
        translations: document.querySelectorAll('.ai-translation').length,
        before: before,
        backgroundImage: cs.backgroundImage,
        animationName: cs.animationName,
        pickerStillActive: !!document.querySelector('.ai-picker-overlay')
      });
    })()`);
    const skelClick = typeof skelClickRaw === 'string' && skelClickRaw.startsWith('{')
      ? JSON.parse(skelClickRaw) : null;
    // 规格 #72：点击后、译文到达前，原文块上必须有**可观测**的进行中骨架
    // （契约：data-ai-translated="pending" + page-translate.css 的扫光渐变/动画）
    check('区块骨架：点击后译文到达之前已标 pending，且此时还没有任何译文节点',
      !!skelClick && skelClick.ok === true && skelClick.pending === 'pending' &&
        skelClick.translations === skelClick.before,
      JSON.stringify(skelClick && {
        pending: skelClick.pending,
        translations: skelClick.translations,
        before: skelClick.before,
      }));
    check('区块骨架：pending 骨架真有可见的扫光样式与动画（不只是个属性）',
      !!skelClick && String(skelClick.backgroundImage).includes('linear-gradient') &&
        skelClick.animationName === 'ai-translate-pending-sweep',
      JSON.stringify(skelClick && {
        backgroundImage: String(skelClick.backgroundImage).slice(0, 60),
        animationName: skelClick.animationName,
      }));
    // 独立的第二次求值：请求仍在途（[delay] 2 秒）时骨架依然在，译文仍未出现
    const skelInFlight = await skelPage.evalInPage(`(function(){
      var el = document.getElementById('sk-block');
      var cs = el ? getComputedStyle(el) : null;
      return JSON.stringify({
        pending: el ? el.getAttribute('data-ai-translated') : null,
        translations: document.querySelectorAll('.ai-translation').length,
        animationName: cs ? cs.animationName : '',
      });
    })()`);
    const skelInFlightState = typeof skelInFlight === 'string' && skelInFlight.startsWith('{')
      ? JSON.parse(skelInFlight) : null;
    // 请求是真的发出去了（listener 到 mock 之间有几毫秒上传延迟，先等它落地再断言"仍在途"）
    const skelRequestSeen = await waitRequestCount(SKELETON_TEXT, 1, 4000);
    check('区块骨架：请求仍在途时骨架持续可见（译文尚未插入）',
      skelRequestSeen === 1 &&
        !!skelInFlightState && skelInFlightState.pending === 'pending' &&
        skelInFlightState.translations === 0 &&
        skelInFlightState.animationName === 'ai-translate-pending-sweep' &&
        (lastRequestFor(SKELETON_TEXT) || {}).finished !== true,
      JSON.stringify(skelInFlightState));
    // 等译文到达：一次性插入（探针里出现且只出现一个长度 = 完整译文长度），骨架样式撤下
    let skelDone = null;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      skelDone = await skelPage.evalInPage(`(function(){
        var el = document.getElementById('sk-block');
        var next = el ? el.nextElementSibling : null;
        var cs = el ? getComputedStyle(el) : null;
        return JSON.stringify({
          pending: el ? el.getAttribute('data-ai-translated') : null,
          inserted: !!(next && next.classList.contains('ai-translation')),
          text: next ? String(next.textContent || '') : '',
          animationName: cs ? cs.animationName : '',
        });
      })()`);
      if (typeof skelDone === 'string' && skelDone.startsWith('{')) {
        const parsed = JSON.parse(skelDone);
        if (parsed.inserted) {
          skelDone = parsed;
          break;
        }
      }
      skelDone = null;
    }
    const skelExpected = '[译]' + SKELETON_TEXT;
    // 译文节点里还挂着取消按钮的「×」，所以按 includes 比较全文（既有 picker 断言同口径）
    check('区块骨架：译文到达后一次性插入完整译文（data-ai-translated 由 pending 改成 true）',
      !!skelDone && skelDone.pending === 'true' && skelDone.inserted === true &&
        String(skelDone.text).includes(skelExpected),
      JSON.stringify(skelDone && {
        pending: skelDone.pending,
        inserted: skelDone.inserted,
        text: String(skelDone.text).slice(0, 80),
      }));
    const skelInsertProbe = await readInsertionProbe(skelPage.evalInPage);
    const skelLengths = [...new Set((skelInsertProbe && skelInsertProbe.lengths) || [])];
    check('区块骨架：译文一次性插入（探针只观察到一种文本长度，无逐字符增长）',
      skelLengths.length === 1 && skelLengths[0] >= skelExpected.length,
      JSON.stringify({ distinctLengths: skelLengths, expectedLen: skelExpected.length,
        events: skelInsertProbe && skelInsertProbe.events }));
    check('区块骨架：译文插入后扫光骨架样式撤下（animation 不再生效）',
      !!skelDone && skelDone.animationName !== 'ai-translate-pending-sweep',
      JSON.stringify(skelDone && { animationName: skelDone.animationName }));
    check('区块骨架：整条链路只发一次请求（骨架不是靠反复重试撑出来的）',
      requestsFor(SKELETON_TEXT).length === 1,
      `requests=${requestsFor(SKELETON_TEXT).length}`);

    // (4.4) 点空白仍退出选段模式（HTML 路径）：真实鼠标序列 mousemove → mousedown → mouseup → click。
    // 坐标取视口右下角（正文 max-width 720 之外），mousedown 即退出且不触发翻译。
    const skelBlankTrigger = await enterPickerOn('/skeleton', swSessionForPicker);
    let skelBlankPickerShown = false;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if ((await skelPage.evalInPage(`!!document.querySelector('.ai-picker-overlay')`)) === true) {
        skelBlankPickerShown = true;
        break;
      }
    }
    const skelBlankRaw = await skelPage.evalInPage(`(function(){
      var x = window.innerWidth - 8, y = window.innerHeight - 8;
      var hit = document.elementFromPoint(x, y);
      var pickable = !!(hit && hit.closest &&
        hit.closest('p,h1,h2,h3,h4,h5,h6,li,td,th,blockquote,pre,summary'));
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({ pickable: pickable, active: !!document.querySelector('.ai-picker-overlay') });
    })()`);
    const skelBlank = typeof skelBlankRaw === 'string' && skelBlankRaw.startsWith('{')
      ? JSON.parse(skelBlankRaw) : null;
    check('选段模式：点空白退出（HTML 路径，真实鼠标序列）',
      skelBlankTrigger === 'sent' && skelBlankPickerShown === true &&
        !!skelBlank && skelBlank.pickable === false && skelBlank.active === false,
      JSON.stringify({ trigger: skelBlankTrigger, shown: skelBlankPickerShown, blank: skelBlank }));

    // 骨架样式契约（原 pending-skeleton.test.js CSS 源码正则 → 真实计算样式）：
    // 正常模式有扫光动画；减少动态效果下静止且保留静态可见提示。
    await cdp.send('Emulation.setEmulatedMedia',
      { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] }, skelPage.sessionId);
    const skelNormalStyleRaw = await skelPage.evalInPage(`(function(){
      var probe = document.createElement('div');
      probe.setAttribute('data-ai-translated', 'pending');
      probe.textContent = 'probe';
      document.body.appendChild(probe);
      var cs = getComputedStyle(probe);
      var out = { backgroundImage: cs.backgroundImage, animationName: cs.animationName };
      probe.remove();
      return JSON.stringify(out);
    })()`);
    await cdp.send('Emulation.setEmulatedMedia',
      { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, skelPage.sessionId);
    const skelReducedStyleRaw = await skelPage.evalInPage(`(function(){
      var probe = document.createElement('div');
      probe.setAttribute('data-ai-translated', 'pending');
      probe.textContent = 'probe';
      document.body.appendChild(probe);
      var cs = getComputedStyle(probe);
      var out = { animationName: cs.animationName, boxShadow: cs.boxShadow, backgroundImage: cs.backgroundImage };
      probe.remove();
      return JSON.stringify(out);
    })()`);
    await cdp.send('Emulation.setEmulatedMedia', { features: [] }, skelPage.sessionId);
    const skelNormalStyle = typeof skelNormalStyleRaw === 'string' && skelNormalStyleRaw.startsWith('{')
      ? JSON.parse(skelNormalStyleRaw) : null;
    const skelReducedStyle = typeof skelReducedStyleRaw === 'string' && skelReducedStyleRaw.startsWith('{')
      ? JSON.parse(skelReducedStyleRaw) : null;
    check('区块骨架样式：pending 块有可见的扫光渐变与动画（不依赖内联样式）',
      !!skelNormalStyle && String(skelNormalStyle.backgroundImage).includes('linear-gradient') &&
        skelNormalStyle.animationName === 'ai-translate-pending-sweep',
      JSON.stringify(skelNormalStyle));
    check('区块骨架样式：减少动态效果下动画静止且保留静态可见提示',
      !!skelReducedStyle && skelReducedStyle.animationName === 'none' &&
        String(skelReducedStyle.boxShadow).includes('inset'),
      JSON.stringify(skelReducedStyle));

    await cdp.send('Target.closeTarget', { targetId: skelPage.targetId });

    // ==================== 4.6) 内容脚本交互（ticket #93） ====================
    // 真实 Chrome 里验证：#87 的图片选区 user-select 恢复、剪贴板兜底与看门狗复位。
    const interactionPage = await openPickerPage('/interactions');
    check('内容脚本交互：夹具页已加载且内容脚本已注入',
      interactionPage.injected === true, String(interactionPage.injected));
    const iw = interactionPage.evalInWorldOfPage;
    await iw(`(function(){
      window.__e2eErrors = [];
      window.addEventListener('error', function(e){
        window.__e2eErrors.push('error: ' + (e.message || (e.error && e.error.message) || e.error));
      });
      window.addEventListener('unhandledrejection', function(e){
        window.__e2eErrors.push('rejection: ' + ((e.reason && e.reason.message) || e.reason));
      });
      return 'ok';
    })()`);

    // 弹窗拖动：rAF 合帧生效 + pointercancel 撤销拖动（原 interaction-guards 源码守卫 → e2e）
    const popupDragRaw = await iw(`(async function(){
      function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
      createTranslatorPopup('drag source');
      renderCompletedText('DRAG_RESULT');
      await sleep(300); // 等弹窗入场动画（scale 0.96 → 1）结束再量基线
      var popup = document.getElementById('ai-translator-popup');
      if (!popup) return JSON.stringify({ ok: false, reason: 'NO_POPUP' });
      var rect0 = popup.getBoundingClientRect();
      var hx = Math.round(rect0.left + Math.min(60, rect0.width / 3));
      var hy = Math.round(rect0.top + 18);
      var target = popup.querySelector('.translator-header');
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: hx, clientY: hy }));
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: hx - 80, clientY: hy }));
      await sleep(40);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: hx - 80, clientY: hy }));
      var rect1 = popup.getBoundingClientRect();
      var moved = Math.abs(rect1.left - rect0.left) > 10 || Math.abs(rect1.top - rect0.top) > 10;
      // pointercancel 必须复位拖动状态：再按下后取消，后续移动不再带动弹窗
      var hx2 = Math.round(rect1.left + Math.min(60, rect1.width / 3));
      var hy2 = Math.round(rect1.top + 18);
      var target2 = popup.querySelector('.translator-header');
      target2.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: hx2, clientY: hy2 }));
      document.dispatchEvent(new Event('pointercancel', { bubbles: true }));
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: hx2 + 200, clientY: hy2 + 150 }));
      await sleep(40);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: hx2 + 200, clientY: hy2 + 150 }));
      var rect2 = popup.getBoundingClientRect();
      var cancelHeld = Math.abs(rect2.left - rect1.left) <= 1 && Math.abs(rect2.top - rect1.top) <= 1;
      return JSON.stringify({
        ok: true, moved: moved, cancelHeld: cancelHeld,
        before: { left: rect0.left, top: rect0.top }, after: { left: rect1.left, top: rect1.top },
        errors: window.__e2eErrors.slice()
      });
    })()`);
    const popupDrag = typeof popupDragRaw === 'string' && popupDragRaw.startsWith('{')
      ? JSON.parse(popupDragRaw) : null;
    check('弹窗拖动：拖动后位置变化且不产生未捕获异常',
      !!popupDrag && popupDrag.ok === true && popupDrag.moved === true &&
        popupDrag.errors.length === 0,
      JSON.stringify(popupDrag));
    check('弹窗拖动：pointercancel 后拖动状态复位，后续移动不再带动弹窗',
      !!popupDrag && popupDrag.ok === true && popupDrag.cancelHeld === true,
      JSON.stringify(popupDrag && { cancelHeld: popupDrag.cancelHeld, after: popupDrag.after }));

    // 窗口 resize 后弹窗必须被重新夹回视口内
    await iw(`(async function(){
      function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
      var popup = document.getElementById('ai-translator-popup');
      if (!popup) return 'no-popup';
      var r = popup.getBoundingClientRect();
      var hx = Math.round(r.left + Math.min(60, r.width / 3));
      var hy = Math.round(r.top + 18);
      var target = popup.querySelector('.translator-header');
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: hx, clientY: hy }));
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: window.innerWidth - 5, clientY: window.innerHeight - 5 }));
      await sleep(40);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: window.innerWidth - 5, clientY: window.innerHeight - 5 }));
      return 'moved';
    })()`);
    await cdp.send('Emulation.setDeviceMetricsOverride',
      { width: 420, height: 520, deviceScaleFactor: 1, mobile: false }, interactionPage.sessionId);
    await sleep(400);
    const popupClampRaw = await iw(`(function(){
      var popup = document.getElementById('ai-translator-popup');
      if (!popup) return JSON.stringify({ ok: false, reason: 'NO_POPUP' });
      var r = popup.getBoundingClientRect();
      return JSON.stringify({
        ok: true, left: r.left, top: r.top, right: r.right, bottom: r.bottom,
        innerWidth: window.innerWidth, innerHeight: window.innerHeight
      });
    })()`);
    const popupClamp = typeof popupClampRaw === 'string' && popupClampRaw.startsWith('{')
      ? JSON.parse(popupClampRaw) : null;
    check('弹窗 resize：窗口尺寸变化后弹窗被夹回视口内',
      !!popupClamp && popupClamp.ok === true &&
        popupClamp.left >= 1 && popupClamp.top >= 1 &&
        popupClamp.right <= popupClamp.innerWidth + 1 &&
        popupClamp.bottom <= popupClamp.innerHeight + 1,
      JSON.stringify(popupClamp));
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, interactionPage.sessionId);
    await sleep(300);
    await iw(`(function(){
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return 'ok';
    })()`);

    // 图片选区：进入/退出恢复宿主原有 body 内联 user-select（含 !important 优先级）
    const imgPickerRaw = await iw(`(function(){
      document.body.style.setProperty('user-select', 'text');
      var before = document.body.style.getPropertyValue('user-select');
      window.dispatchEvent(new CustomEvent('ai-translator:trigger-image-picker'));
      var during = document.body.style.getPropertyValue('user-select');
      var overlayDuring = !!document.querySelector('.ai-image-picker-overlay');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      var after = document.body.style.getPropertyValue('user-select');
      var overlayAfter = !!document.querySelector('.ai-image-picker-overlay');

      document.body.style.setProperty('user-select', 'all', 'important');
      window.dispatchEvent(new CustomEvent('ai-translator:trigger-image-picker'));
      var during2 = document.body.style.getPropertyValue('user-select');
      window.dispatchEvent(new CustomEvent('ai-translator:trigger-image-picker')); // 活跃期间重复进入不得覆盖快照
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      var after2 = document.body.style.getPropertyValue('user-select');
      var priority2 = document.body.style.getPropertyPriority('user-select');
      document.body.style.removeProperty('user-select');
      return JSON.stringify({
        before: before, during: during, overlayDuring: overlayDuring,
        after: after, overlayAfter: overlayAfter,
        during2: during2, after2: after2, priority2: priority2
      });
    })()`);
    const imgPicker = typeof imgPickerRaw === 'string' && imgPickerRaw.startsWith('{')
      ? JSON.parse(imgPickerRaw) : null;
    check('图片选区交互：进入时禁用文本选择、退出恢复原有 user-select 内联值（含优先级）',
      !!imgPicker && imgPicker.before === 'text' && imgPicker.during === 'none' &&
        imgPicker.overlayDuring === true && imgPicker.after === 'text' &&
        imgPicker.overlayAfter === false && imgPicker.during2 === 'none' &&
        imgPicker.after2 === 'all' && imgPicker.priority2 === 'important',
      JSON.stringify(imgPicker));

    // 剪贴板：navigator.clipboard 缺失 / writeText 同步抛错时落到 execCommand('copy') 且不产生未捕获异常
    const clipboardSetup = await iw(`(function(){
      createTranslatorPopup('clipboard source');
      renderCompletedText('COPY_TARGET_TEXT');
      window.__copyCalls = [];
      window.__origExecCommand = document.execCommand;
      document.execCommand = function(cmd){
        var sel = window.getSelection();
        window.__copyCalls.push({ cmd: cmd, selected: sel ? sel.toString() : '' });
        return true;
      };
      window.__origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard') || null;
      return 'ok';
    })()`);
    check('剪贴板交互：弹窗与复制兜底探针已安装', clipboardSetup === 'ok', String(clipboardSetup));
    const copyMissingRaw = await iw(`(function(){
      Object.defineProperty(navigator, 'clipboard', { configurable: true, get: function(){ return undefined; } });
      window.__copyCalls.length = 0;
      var btn = document.querySelector('#translator-copy-btn');
      var err = null;
      try { btn.click(); } catch (e) { err = e.message; }
      return JSON.stringify({
        err: err,
        calls: window.__copyCalls.slice(),
        title: btn.title,
        copiedClass: btn.classList.contains('copied'),
        errors: window.__e2eErrors.slice()
      });
    })()`);
    const copyMissing = typeof copyMissingRaw === 'string' && copyMissingRaw.startsWith('{')
      ? JSON.parse(copyMissingRaw) : null;
    check('剪贴板交互：navigator.clipboard 缺失时点击复制不抛错并落到 execCommand 兜底',
      !!copyMissing && copyMissing.err === null && copyMissing.calls.length === 1 &&
        copyMissing.calls[0].cmd === 'copy' &&
        String(copyMissing.calls[0].selected).includes('COPY_TARGET_TEXT') &&
        copyMissing.title === '已复制' && copyMissing.copiedClass === true &&
        copyMissing.errors.length === 0,
      JSON.stringify(copyMissing));
    const copyThrowRaw = await iw(`(function(){
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: function(){ throw new Error('Clipboard API blocked in insecure context'); },
          write: function(){ throw new Error('Clipboard API blocked in insecure context'); }
        }
      });
      window.__copyCalls.length = 0;
      var btn = document.querySelector('#translator-copy-btn');
      var err = null;
      try { btn.click(); } catch (e) { err = e.message; }
      return JSON.stringify({
        err: err,
        calls: window.__copyCalls.slice(),
        title: btn.title,
        copiedClass: btn.classList.contains('copied'),
        errors: window.__e2eErrors.slice()
      });
    })()`);
    const copyThrow = typeof copyThrowRaw === 'string' && copyThrowRaw.startsWith('{')
      ? JSON.parse(copyThrowRaw) : null;
    check('剪贴板交互：writeText 同步抛错不产生未捕获异常并落到 execCommand 兜底',
      !!copyThrow && copyThrow.err === null && copyThrow.calls.length === 1 &&
        copyThrow.calls[0].cmd === 'copy' &&
        String(copyThrow.calls[0].selected).includes('COPY_TARGET_TEXT') &&
        copyThrow.title === '已复制' && copyThrow.copiedClass === true &&
        copyThrow.errors.length === 0,
      JSON.stringify(copyThrow));
    // 还原剪贴板 / execCommand / 关闭弹窗，为看门狗用例留干净状态
    await iw(`(function(){
      if (window.__origClipboardDesc) Object.defineProperty(navigator, 'clipboard', window.__origClipboardDesc);
      else { try { delete navigator.clipboard; } catch (e) {} }
      document.execCommand = window.__origExecCommand;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      window.__e2eErrors.length = 0;
      return 'ok';
    })()`);

    // 看门狗：把 130s 真实定时器缩短成 80ms（只影响隔离世界的 setTimeout），
    // 验证超时后 isImageTranslating 复位 → 点空白可关弹窗，之后可重新发起图片翻译。
    const watchdogStartRaw = await iw(`(function(){
      window.__origSetTimeout = window.setTimeout;
      window.setTimeout = function(fn, delay){
        var args = Array.prototype.slice.call(arguments, 2);
        var d = (typeof delay === 'number' && delay >= 100000) ? 80 : delay;
        return window.__origSetTimeout.apply(window, [fn, d].concat(args));
      };
      window.__aiTranslatorShowImageLoading();
      var popup = document.getElementById('ai-translator-popup');
      var textEl = popup ? popup.querySelector('.translated-text') : null;
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return JSON.stringify({
        popup: !!popup,
        text: textEl ? (textEl.textContent || '') : '',
        stillOpenWhileLoading: !!document.getElementById('ai-translator-popup')
      });
    })()`);
    const watchdogStart = typeof watchdogStartRaw === 'string' && watchdogStartRaw.startsWith('{')
      ? JSON.parse(watchdogStartRaw) : null;
    check('看门狗：图片加载中弹窗出现且点击空白不得关闭',
      !!watchdogStart && watchdogStart.popup === true &&
        watchdogStart.stillOpenWhileLoading === true,
      JSON.stringify(watchdogStart));
    let watchdogTimeoutState = null;
    for (let i = 0; i < 40; i++) {
      await sleep(50);
      const raw = await iw(`(function(){
        var popup = document.getElementById('ai-translator-popup');
        var textEl = popup ? popup.querySelector('.translated-text') : null;
        return JSON.stringify({
          exists: !!popup,
          text: textEl ? (textEl.textContent || '') : '',
          busy: textEl ? textEl.getAttribute('aria-busy') : null,
          errors: window.__e2eErrors.slice()
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const st = JSON.parse(raw);
        if (st.exists && String(st.text).includes('翻译超时')) {
          watchdogTimeoutState = st;
          break;
        }
      }
    }
    check('看门狗：超时后弹窗展示超时错误且无未捕获异常',
      !!watchdogTimeoutState && String(watchdogTimeoutState.text).includes('翻译超时') &&
        watchdogTimeoutState.busy === 'false' && watchdogTimeoutState.errors.length === 0,
      JSON.stringify(watchdogTimeoutState));
    const watchdogCloseRaw = await iw(`(function(){
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      var closed = !document.getElementById('ai-translator-popup');
      window.setTimeout = window.__origSetTimeout;
      window.__aiTranslatorShowImageLoading();
      window.__aiTranslatorShowImagePopup('WATCHDOG_RETRY_OK', 'remote');
      var popup = document.getElementById('ai-translator-popup');
      var textEl = popup ? popup.querySelector('.translated-text') : null;
      var retryText = textEl ? (textEl.textContent || '') : '';
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return JSON.stringify({
        closed: closed,
        retryText: retryText,
        closedAfterRetry: !document.getElementById('ai-translator-popup'),
        errors: window.__e2eErrors.slice()
      });
    })()`);
    const watchdogClose = typeof watchdogCloseRaw === 'string' && watchdogCloseRaw.startsWith('{')
      ? JSON.parse(watchdogCloseRaw) : null;
    check('看门狗：超时后点空白可关闭弹窗，且可重新发起图片翻译并正常关闭',
      !!watchdogClose && watchdogClose.closed === true &&
        String(watchdogClose.retryText).includes('WATCHDOG_RETRY_OK') &&
        watchdogClose.closedAfterRetry === true &&
        watchdogClose.errors.length === 0,
      JSON.stringify(watchdogClose));
    await cdp.send('Target.closeTarget', { targetId: interactionPage.targetId });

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

    // ==================== 6.1) PDF 单段骨架（spec #72「骨架出现但译文一次性插入」） ====================
    // 独立一份单页 PDF（/slow.pdf）+ 独立标签页：避免与上面「翻译本页」互踩缓存与浮层。
    // 该段落 105 码点 > 预取门槛 100，且单行 10pt（高度 < 16px）→ 两种预取筛选都不收它，
    // 点击必然走真实请求；[delay] 让 mock 压 2 秒，骨架有独立的观测窗口。
    const slowPdfTarget = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const slowPdfSession = (await cdp.send('Target.attachToTarget', {
      targetId: slowPdfTarget.result.targetId, flatten: true,
    })).result.sessionId;
    await cdp.send('Runtime.enable', {}, slowPdfSession);
    await cdp.send('Page.navigate', {
      url: `chrome-extension://${extId}/pdf-viewer.html?file=http://127.0.0.1:${FIXTURE_PORT}/slow.pdf`,
    }, slowPdfSession);
    const slowEval = async (expression) => {
      const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, slowPdfSession);
      if (res.result?.exceptionDetails) {
        return `EXCEPTION: ${res.result.exceptionDetails.exception?.description?.slice(0, 200)}`;
      }
      return res.result?.result?.value;
    };
    let slowPdfReady = false;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const raw = await slowEval(`(function(){
        var app = window.PDFViewerApplication;
        return JSON.stringify({
          pages: app && app.pdfDocument ? app.pdfDocument.numPages : 0,
          spans: document.querySelectorAll('.textLayer span').length,
          debug: !!(window.__ptDebug && window.__ptDebug.collectPdfParagraphs)
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const state = JSON.parse(raw);
        if (state.pages > 0 && state.spans > 0 && state.debug) {
          slowPdfReady = true;
          break;
        }
      }
    }
    check('PDF 骨架：第二份单页 PDF 已加载且文本层/段落模型可用', slowPdfReady === true, String(slowPdfReady));
    // 段落模型里找出带 [delay] 的那一段：坐标用来模拟一次真实的悬停点选
    const slowParaRaw = await slowEval(`(function(){
      var page = document.querySelector('#viewerContainer .page');
      if (!page) return JSON.stringify({ ok: false, reason: 'NO_PAGE' });
      var paras = window.__ptDebug.collectPdfParagraphs(page);
      var hit = null;
      for (var i = 0; i < paras.length; i++) {
        if (String(paras[i].text).indexOf('[delay]') >= 0) { hit = paras[i]; break; }
      }
      if (!hit) {
        return JSON.stringify({ ok: false, reason: 'NO_MARKER',
          texts: paras.map(function(p){ return String(p.text).slice(0, 40); }) });
      }
      var pr = page.getBoundingClientRect();
      var bl = page.clientLeft || 0, bt = page.clientTop || 0;
      return JSON.stringify({
        ok: true,
        text: hit.text,
        x: Math.round(pr.left + bl + (hit.left + hit.right) / 2),
        y: Math.round(pr.top + bt + (hit.top + hit.bottom) / 2),
        paras: paras.length
      });
    })()`);
    const slowPara = typeof slowParaRaw === 'string' && slowParaRaw.startsWith('{') ? JSON.parse(slowParaRaw) : null;
    check('PDF 骨架：段落模型里找到带 [delay] 标记的段落', !!slowPara && slowPara.ok === true,
      JSON.stringify(slowPara));
    const pdfSkelExpected = '[译]' + (slowPara ? slowPara.text : '');

    // 进选段模式：扩展页仍走 runtime 广播（与上面「翻译本页」同一路径），但目标 tab id
    // 直接问页面自己——chrome.tabs.query 报回来的 url 不含 ?file= 查询串，两个 PDF 标签页
    // 的 url 完全一样，按 url 根本区分不出「哪一个是 /slow.pdf」。
    const slowTabIdRaw = await slowEval(
      `new Promise(function (resolve) {
        chrome.tabs.getCurrent(function (tab) { resolve(String(tab && tab.id)); });
      })`);
    const slowTabId = Number(slowTabIdRaw);
    check('PDF 骨架：拿到该标签页的 tab id（扩展页自报）',
      Number.isInteger(slowTabId) && slowTabId > 0, String(slowTabIdRaw));
    const swTargetsForSkeleton = await cdp.send('Target.getTargets');
    const swForSkeleton = (swTargetsForSkeleton.result?.targetInfos || []).find(
      (t) => t.type === 'service_worker' && String(t.url || '').includes(extId));
    check('PDF 骨架：找到后台 service worker', !!swForSkeleton, String(!!swForSkeleton));
    const swSkeletonSession = swForSkeleton
      ? (await cdp.send('Target.attachToTarget', {
        targetId: swForSkeleton.targetId, flatten: true,
      })).result.sessionId
      : null;
    // 进入/重新进入选段模式共用同一条后台广播路径（扩展页仍走 runtime 广播）
    const triggerPdfPicker = async () => {
      if (!swSkeletonSession) return null;
      const triggerRes = await cdp.send('Runtime.evaluate', {
        expression: `new Promise(function (resolve) {
          chrome.runtime.sendMessage({ action: 'trigger-page-translate', _targetTabId: ${slowTabId} },
            function (response) {
              resolve(JSON.stringify({ response: response || null,
                lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null }));
            });
        })`,
        returnByValue: true,
        awaitPromise: true,
      }, swSkeletonSession);
      const rawTrigger = triggerRes.result?.result?.value;
      return typeof rawTrigger === 'string' && rawTrigger.startsWith('{')
        ? JSON.parse(rawTrigger) : null;
    };
    const waitPdfPicker = async () => {
      for (let i = 0; i < 40; i++) {
        await sleep(100);
        if ((await slowEval(`!!document.querySelector('.ai-picker-overlay')`)) === true) return true;
      }
      return false;
    };
    const skeletonTrigger = await triggerPdfPicker();
    check('PDF 骨架：进入选段模式的消息已广播（无传输错误）',
      !!skeletonTrigger && skeletonTrigger.response !== null && skeletonTrigger.lastError === null,
      JSON.stringify(skeletonTrigger));
    const pdfPickerShown = await waitPdfPicker();
    check('PDF 骨架：选段模式已生效（覆盖层存在）', pdfPickerShown === true, String(pdfPickerShown));
    check('PDF 骨架：进入选段模式后该段落没有被预取，点击必然走真实请求',
      requestsFor(slowPara ? slowPara.text : '').length === 0,
      `requests=${requestsFor(slowPara ? slowPara.text : '').length}`);

    // (6.1.1) 点空白仍退出选段模式（PDF 路径）：真实鼠标序列 mousemove → mousedown → mouseup → click。
    // 坐标取视口右下角（不在 .page 上）——mousedown 是退出点，后续 click 不应再被选段模式接住。
    const pdfBlankRaw = await slowEval(`(function(){
      var x = window.innerWidth - 8, y = window.innerHeight - 8;
      var hit = document.elementFromPoint(x, y);
      var onPage = !!(hit && hit.closest && hit.closest('.page'));
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({ onPage: onPage, active: !!document.querySelector('.ai-picker-overlay') });
    })()`);
    const pdfBlank = typeof pdfBlankRaw === 'string' && pdfBlankRaw.startsWith('{')
      ? JSON.parse(pdfBlankRaw) : null;
    check('PDF 骨架：点空白退出选段模式（PDF 路径，真实鼠标序列）',
      pdfPickerShown === true && !!pdfBlank && pdfBlank.onPage === false && pdfBlank.active === false,
      JSON.stringify(pdfBlank));
    const pdfReenterTrigger = await triggerPdfPicker();
    const pdfReenterShown = await waitPdfPicker();
    check('PDF 骨架：点空白退出后可重新进入选段模式',
      !!pdfReenterTrigger && pdfReenterTrigger.lastError === null && pdfReenterShown === true,
      JSON.stringify({ trigger: pdfReenterTrigger, shown: pdfReenterShown }));

    // (6.1.1b) PDF picker 悬停覆盖层 + 滚动/resize/DOM 变更守卫（HTML 引擎在 PDF 下必须保持为空）
    const pdfGuardRaw = await slowEval(`(async function(){
      function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
      window.__pdfGuardErrors = [];
      var onErr = function(e){ window.__pdfGuardErrors.push('error: ' + (e.message || e.error || e)); };
      var onRej = function(e){ window.__pdfGuardErrors.push('rejection: ' + ((e.reason && e.reason.message) || e.reason)); };
      window.addEventListener('error', onErr);
      window.addEventListener('unhandledrejection', onRej);
      var page = document.querySelector('#viewerContainer .page');
      var paras = page ? window.__ptDebug.collectPdfParagraphs(page) : [];
      var target = null;
      for (var i = 0; i < paras.length; i++) {
        if (String(paras[i].text).indexOf('[delay]') >= 0) { target = paras[i]; break; }
      }
      if (!page || !target) return JSON.stringify({ ok: false, reason: 'NO_TARGET' });
      var pr = page.getBoundingClientRect();
      var bl = page.clientLeft || 0, bt = page.clientTop || 0;
      var x = Math.round(pr.left + bl + (target.left + target.right) / 2);
      var y = Math.round(pr.top + bt + (target.top + target.bottom) / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      await sleep(70);
      var overlay = document.querySelector('.ai-picker-overlay');
      var shown = !!overlay && getComputedStyle(overlay).display !== 'none';
      var or = overlay ? overlay.getBoundingClientRect() : null;
      var aligned = shown && overlay &&
        Math.abs(parseFloat(overlay.style.left) -
          (pr.left + bl + target.left + window.scrollX)) <= 2 &&
        Math.abs(parseFloat(overlay.style.top) -
          (pr.top + bt + target.top + window.scrollY)) <= 2 &&
        Math.abs(parseFloat(overlay.style.width) -
          Math.max(4, target.right - target.left)) <= 2;
      var vc = document.getElementById('viewerContainer');
      if (vc) vc.dispatchEvent(new Event('scroll'));
      window.dispatchEvent(new Event('resize'));
      var probe = document.createElement('div');
      probe.id = 'pdf-picker-guard-probe';
      document.body.appendChild(probe);
      probe.remove();
      await sleep(120);
      var activeAfter = !!document.querySelector('.ai-picker-overlay');
      window.removeEventListener('error', onErr);
      window.removeEventListener('unhandledrejection', onRej);
      return JSON.stringify({
        ok: true, shown: shown, aligned: aligned, activeAfter: activeAfter,
        errors: window.__pdfGuardErrors.slice()
      });
    })()`);
    const pdfGuard = typeof pdfGuardRaw === 'string' && pdfGuardRaw.startsWith('{')
      ? JSON.parse(pdfGuardRaw) : null;
    check('PDF 悬停：悬停文本层段落显示高亮覆盖层且坐标匹配段落框',
      !!pdfGuard && pdfGuard.ok === true && pdfGuard.shown === true && pdfGuard.aligned === true,
      JSON.stringify(pdfGuard));
    check('PDF 守卫：picker 激活时滚动/resize/DOM 变更无异常、不误退出、不产生新请求',
      !!pdfGuard && pdfGuard.ok === true && pdfGuard.activeAfter === true &&
        pdfGuard.errors.length === 0 &&
        requestsFor(slowPara ? slowPara.text : '').length === 0,
      JSON.stringify({ guard: pdfGuard, requests: requestsFor(slowPara ? slowPara.text : '').length }));

    const pdfInsertProbeInstalled = await installInsertionProbe(slowEval, '.ai-pdf-translation');
    check('PDF 骨架：一次性插入探针已安装', pdfInsertProbeInstalled === 'ok', String(pdfInsertProbeInstalled));
    const pdfSkelClickRaw = await slowEval(`(function(){
      var x = ${slowPara ? slowPara.x : 0}, y = ${slowPara ? slowPara.y : 0};
      var before = document.querySelectorAll('.ai-pdf-translation').length;
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      // 完整真实鼠标序列：mousedown 不再把 PDF 段落命中当成「点空白」退出选段模式
      // （根因是它只看 currentPick，而 PDF 段落只记在 currentPdfPara 上）。
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      var sk = document.querySelector('.ai-pdf-translation-pending');
      var cs = sk ? getComputedStyle(sk) : null;
      return JSON.stringify({
        pendingNode: !!sk,
        pendingAttr: sk ? sk.getAttribute('data-ai-translated') : null,
        boxes: document.querySelectorAll('.ai-pdf-translation').length,
        before: before,
        animationName: cs ? cs.animationName : '',
        pointerEvents: cs ? cs.pointerEvents : '',
        position: cs ? cs.position : '',
        borderStyle: cs ? cs.borderTopStyle : ''
      });
    })()`);
    const pdfSkelClick = typeof pdfSkelClickRaw === 'string' && pdfSkelClickRaw.startsWith('{')
      ? JSON.parse(pdfSkelClickRaw) : null;
    // 规格 #72：PDF 单段点击后、译文到达前必须有可观测的进行中骨架
    // （契约：.ai-pdf-translation-pending + data-ai-translated="pending"，且与 .ai-pdf-translation 区分）
    check('PDF 骨架：点击后译文到达之前已插入进行中骨架，且此时还没有真实浮层',
      !!pdfSkelClick && pdfSkelClick.pendingNode === true &&
        pdfSkelClick.pendingAttr === 'pending' &&
        pdfSkelClick.boxes === pdfSkelClick.before,
      JSON.stringify(pdfSkelClick && {
        pendingNode: pdfSkelClick.pendingNode,
        pendingAttr: pdfSkelClick.pendingAttr,
        boxes: pdfSkelClick.boxes,
      }));
    check('PDF 骨架：骨架按段落绝对定位、不拦截点击，且有扫光动画（可见的进行中提示）',
      !!pdfSkelClick && pdfSkelClick.position === 'absolute' &&
        pdfSkelClick.pointerEvents === 'none' &&
        pdfSkelClick.animationName === 'ai-translate-pending-sweep',
      JSON.stringify(pdfSkelClick && {
        position: pdfSkelClick.position,
        pointerEvents: pdfSkelClick.pointerEvents,
        animationName: pdfSkelClick.animationName,
      }));
    // 独立求值：请求仍在途（[delay] 2 秒）时骨架依然在，真实浮层仍未出现
    const pdfSkelInFlight = await slowEval(`(function(){
      var sk = document.querySelector('.ai-pdf-translation-pending');
      return JSON.stringify({
        pendingNode: !!sk,
        pendingAttr: sk ? sk.getAttribute('data-ai-translated') : null,
        boxes: document.querySelectorAll('.ai-pdf-translation').length
      });
    })()`);
    const pdfSkelInFlightState = typeof pdfSkelInFlight === 'string' && pdfSkelInFlight.startsWith('{')
      ? JSON.parse(pdfSkelInFlight) : null;
    // 同区块骨架：先等请求在 mock 侧落地（上传有毫秒级延迟），再断言它确实还没结算
    const pdfSkelRequestSeen = await waitRequestCount(slowPara ? slowPara.text : '', 1, 4000);
    check('PDF 骨架：请求仍在途时骨架持续可见（真实浮层尚未插入）',
      pdfSkelRequestSeen === 1 &&
        !!pdfSkelInFlightState && pdfSkelInFlightState.pendingNode === true &&
        pdfSkelInFlightState.boxes === 0 &&
        (lastRequestFor(slowPara ? slowPara.text : '') || {}).finished !== true,
      JSON.stringify(pdfSkelInFlightState));
    let pdfSkelDone = null;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const raw = await slowEval(`(function(){
        var nodes = document.querySelectorAll('.ai-pdf-translation');
        return JSON.stringify({
          boxes: nodes.length,
          text: nodes.length ? String(nodes[0].textContent || '') : '',
          skeletons: document.querySelectorAll('.ai-pdf-translation-pending').length
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.boxes > 0) {
          pdfSkelDone = parsed;
          break;
        }
      }
    }
    check('PDF 骨架：译文到达后摘掉骨架、一次性插入真实浮层（含完整译文）',
      !!pdfSkelDone && pdfSkelDone.boxes === 1 && pdfSkelDone.skeletons === 0 &&
        String(pdfSkelDone.text).includes(pdfSkelExpected),
      JSON.stringify(pdfSkelDone && {
        boxes: pdfSkelDone.boxes,
        skeletons: pdfSkelDone.skeletons,
        text: String(pdfSkelDone.text).slice(0, 80),
      }));
    const pdfInsertProbe = await readInsertionProbe(slowEval);
    const pdfLengths = [...new Set((pdfInsertProbe && pdfInsertProbe.lengths) || [])];
    check('PDF 骨架：浮层一次性插入（探针只观察到一种节点文本长度，无逐字/逐段重排）',
      pdfLengths.length === 1 && pdfLengths[0] >= pdfSkelExpected.length,
      JSON.stringify({ distinctLengths: pdfLengths, expectedLen: pdfSkelExpected.length,
        events: pdfInsertProbe && pdfInsertProbe.events }));
    check('PDF 骨架：整条链路只发一次请求（骨架期间没有重复外发）',
      requestsFor(slowPara ? slowPara.text : '').length === 1,
      `requests=${requestsFor(slowPara ? slowPara.text : '').length}`);
    await cdp.send('Target.closeTarget', { targetId: slowPdfTarget.result.targetId });

    // ==================== 6.2) PDF 项目符号合并键 + 缩放重排 + 去水印（ticket #93） ====================
    const openPdfViewer = async (filePath, options) => {
      const opts = options || {};
      const target = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const targetId = target.result.targetId;
      const sessionId = (await cdp.send('Target.attachToTarget', {
        targetId, flatten: true,
      })).result.sessionId;
      await cdp.send('Page.enable', {}, sessionId);
      if (opts.initScript) {
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: opts.initScript }, sessionId);
      }
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Page.navigate', {
        url: `chrome-extension://${extId}/pdf-viewer.html?file=http://127.0.0.1:${FIXTURE_PORT}${filePath}`,
      }, sessionId);
      const evalFn = async (expression) => {
        const res = await cdp.send('Runtime.evaluate', {
          expression, returnByValue: true, awaitPromise: true,
        }, sessionId);
        if (res.result?.exceptionDetails) {
          return `EXCEPTION: ${res.result.exceptionDetails.exception?.description?.slice(0, 300)}`;
        }
        return res.result?.result?.value;
      };
      let ready = false;
      let state = null;
      for (let i = 0; i < 60; i++) {
        await sleep(250);
        const raw = await evalFn(`(function(){
          var app = window.PDFViewerApplication;
          return JSON.stringify({
            pages: app && app.pdfDocument ? app.pdfDocument.numPages : 0,
            spans: document.querySelectorAll('.textLayer span').length,
            debug: !!(window.__ptDebug && window.__ptDebug.collectPdfParagraphs && window.__ptDebug.groupPdfParagraphs)
          });
        })()`);
        if (typeof raw === 'string' && raw.startsWith('{')) {
          state = JSON.parse(raw);
          if (state.pages > 0 && state.spans > 0 && state.debug) { ready = true; break; }
        }
      }
      return { targetId, sessionId, eval: evalFn, ready, state };
    };
    const attachSwSessionForPdf = async () => {
      const targets = await cdp.send('Target.getTargets');
      const swTarget = (targets.result?.targetInfos || []).find(
        (t) => t.type === 'service_worker' && String(t.url || '').includes(extId));
      if (!swTarget) return null;
      const attached = await cdp.send('Target.attachToTarget', {
        targetId: swTarget.targetId, flatten: true,
      });
      return attached.result?.sessionId || null;
    };
    const swSendPdfMessage = async (session, message) => {
      if (!session) return null;
      const res = await cdp.send('Runtime.evaluate', {
        expression: `new Promise(function(resolve){
          chrome.runtime.sendMessage(${JSON.stringify(message)}, function(response){
            resolve(JSON.stringify({
              response: response || null,
              lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null
            }));
          });
        })`,
        returnByValue: true, awaitPromise: true,
      }, session);
      const raw = res.result?.result?.value;
      return typeof raw === 'string' && raw.startsWith('{') ? JSON.parse(raw) : null;
    };
    const pdfTabIdOf = async (viewer) => {
      const raw = await viewer.eval(`new Promise(function(resolve){
        chrome.tabs.getCurrent(function(tab){ resolve(String(tab && tab.id)); });
      })`);
      return Number(raw);
    };
    const swPdfSession = await attachSwSessionForPdf();
    check('PDF 新用例：找到后台 service worker', !!swPdfSession, String(swPdfSession));

    // (6.2.1) 项目符号：单条先翻译后，「翻译本页」仍翻译合并组其余条目（不被键冲突跳过）
    const bulletViewer = await openPdfViewer('/bullets.pdf');
    check('PDF 项目符号：夹具页已加载且文本层/段落模型可用',
      bulletViewer.ready === true, JSON.stringify(bulletViewer.state));
    let bulletModel = null;
    for (let i = 0; i < 30; i++) {
      const raw = await bulletViewer.eval(`(function(){
        var page = document.querySelector('#viewerContainer .page');
        if (!page) return JSON.stringify({ ok: false, reason: 'NO_PAGE' });
        var paras = window.__ptDebug.collectPdfParagraphs(page);
        var grouped = window.__ptDebug.groupPdfParagraphs(page);
        return JSON.stringify({
          ok: true,
          paras: paras.map(function(p){
            return { text: p.text, left: p.left, top: p.top, right: p.right, bottom: p.bottom };
          }),
          grouped: grouped.map(function(g){
            return {
              text: g.text, count: g.count, group: !!g.group,
              memberKeys: g.memberKeys || [], left: g.left, top: g.top,
              right: g.right, bottom: g.bottom
            };
          })
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        bulletModel = JSON.parse(raw);
        if (bulletModel.ok && bulletModel.grouped && bulletModel.grouped.length >= 1) break;
      }
      await sleep(150);
    }
    check('PDF 项目符号：三条项目符号解析为 3 段且合并组包含全部成员',
      !!bulletModel && bulletModel.ok === true &&
        bulletModel.paras.length === 3 &&
        bulletModel.grouped.length === 1 &&
        bulletModel.grouped[0].group === true &&
        bulletModel.grouped[0].count === 3 &&
        bulletModel.grouped[0].memberKeys.length === 3 &&
        String(bulletModel.grouped[0].text).includes(BULLET_PDF_LINES[0]) &&
        String(bulletModel.grouped[0].text).includes(BULLET_PDF_LINES[1]) &&
        String(bulletModel.grouped[0].text).includes(BULLET_PDF_LINES[2]),
      JSON.stringify(bulletModel && {
        paras: bulletModel.paras.map((p) => p.text),
        grouped: bulletModel.grouped,
      }));
    const bulletTabId = await pdfTabIdOf(bulletViewer);
    check('PDF 项目符号：拿到该标签页的 tab id',
      Number.isInteger(bulletTabId) && bulletTabId > 0, String(bulletTabId));
    const bulletPickerTrigger = await swSendPdfMessage(swPdfSession, {
      action: 'trigger-page-translate', _targetTabId: bulletTabId,
    });
    let bulletPickerShown = false;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if ((await bulletViewer.eval(`!!document.querySelector('.ai-picker-overlay')`)) === true) {
        bulletPickerShown = true;
        break;
      }
    }
    check('PDF 项目符号：选段模式已进入',
      !!bulletPickerTrigger && bulletPickerTrigger.lastError === null && bulletPickerShown === true,
      JSON.stringify({ trigger: bulletPickerTrigger, shown: bulletPickerShown }));
    const bulletClickRaw = await bulletViewer.eval(`(function(){
      var page = document.querySelector('#viewerContainer .page');
      var paras = window.__ptDebug.collectPdfParagraphs(page);
      if (!paras.length) return JSON.stringify({ ok: false, reason: 'NO_PARA' });
      var first = paras[0];
      var pr = page.getBoundingClientRect();
      var x = Math.round(pr.left + (first.left + first.right) / 2);
      var y = Math.round(pr.top + (first.top + first.bottom) / 2);
      document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return JSON.stringify({ ok: true, text: first.text, x: x, y: y });
    })()`);
    const bulletClick = typeof bulletClickRaw === 'string' && bulletClickRaw.startsWith('{')
      ? JSON.parse(bulletClickRaw) : null;
    check('PDF 项目符号：已点击第一条项目符号（picker 单段入口）',
      !!bulletClick && bulletClick.ok === true, JSON.stringify(bulletClick));
    const firstBulletText = bulletClick ? bulletClick.text : '';
    let singleBulletBoxes = null;
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      const raw = await bulletViewer.eval(`(function(){
        var boxes = Array.prototype.slice.call(document.querySelectorAll('.ai-pdf-translation'));
        return JSON.stringify({
          count: boxes.length,
          boxes: boxes.map(function(b){
            return {
              key: b.getAttribute('data-key') || '',
              text: String(b.textContent || '')
            };
          })
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.count >= 1 && parsed.boxes.some((b) => b.text.includes('[译]' + firstBulletText))) {
          singleBulletBoxes = parsed;
          break;
        }
      }
    }
    check('PDF 项目符号：单段翻译生成单段浮层（data-key 为 single: 前缀）',
      !!singleBulletBoxes && singleBulletBoxes.count === 1 &&
        singleBulletBoxes.boxes[0].key.startsWith('single:') &&
        singleBulletBoxes.boxes[0].text.includes('[译]' + firstBulletText),
      JSON.stringify(singleBulletBoxes));
    const groupText = bulletModel && bulletModel.grouped && bulletModel.grouped[0]
      ? bulletModel.grouped[0].text : '';
    const bulletAllTrigger = await swSendPdfMessage(swPdfSession, {
      action: 'trigger-page-translate-all', _targetTabId: bulletTabId,
    });
    check('PDF 项目符号：已触发「翻译本页」',
      !!bulletAllTrigger && bulletAllTrigger.lastError === null,
      JSON.stringify(bulletAllTrigger));
    let bulletAfterAll = null;
    for (let i = 0; i < 80; i++) {
      await sleep(200);
      const raw = await bulletViewer.eval(`(function(){
        var boxes = Array.prototype.slice.call(document.querySelectorAll('.ai-pdf-translation'));
        return JSON.stringify({
          count: boxes.length,
          boxes: boxes.map(function(b){
            return {
              key: b.getAttribute('data-key') || '',
              mode: b.getAttribute('data-mode') || '',
              text: String(b.textContent || '')
            };
          })
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed.count === 1 && parsed.boxes[0].key.startsWith('group:')) {
          bulletAfterAll = parsed;
          break;
        }
      }
    }
    const normalizedGroupText = String(groupText).replace(/\s+/g, ' ').trim();
    check('PDF 项目符号：整组翻译替换单段浮层，合并组其余条目也被翻译（不被键冲突跳过）',
      !!bulletAfterAll && bulletAfterAll.count === 1 &&
        bulletAfterAll.boxes[0].key.startsWith('group:') &&
        bulletAfterAll.boxes[0].text.includes('[译]' + normalizedGroupText) &&
        bulletAfterAll.boxes[0].text.includes(BULLET_PDF_LINES[1]) &&
        bulletAfterAll.boxes[0].text.includes(BULLET_PDF_LINES[2]),
      JSON.stringify({ box: bulletAfterAll, expected: '[译]' + normalizedGroupText }));
    check('PDF 项目符号：合并组确实发出了包含其余条目的翻译请求',
      requestsFor(groupText).length >= 1 ||
        fixtureState.requests.some((r) => r.text.includes(BULLET_PDF_LINES[1]) &&
          r.text.includes(BULLET_PDF_LINES[2])),
      JSON.stringify(fixtureState.requests.filter((r) => String(r.text).includes(BULLET_PDF_LINES[1])).map((r) => r.text)));
    await cdp.send('Target.closeTarget', { targetId: bulletViewer.targetId });

    // (6.2.2) 缩放/重渲染后浮层仍锚定段落、互不重叠且不越界
    const overlayViewer = await openPdfViewer('/overlay.pdf');
    check('PDF 悬浮层：夹具页已加载且文本层/段落模型可用',
      overlayViewer.ready === true, JSON.stringify(overlayViewer.state));
    let overlayModel = null;
    for (let i = 0; i < 30; i++) {
      const raw = await overlayViewer.eval(`(function(){
        var page = document.querySelector('#viewerContainer .page');
        if (!page) return JSON.stringify({ ok: false, reason: 'NO_PAGE' });
        var paras = window.__ptDebug.collectPdfParagraphs(page);
        return JSON.stringify({
          ok: true,
          paras: paras.map(function(p){ return { text: p.text, topPct: p.topPct, bottomPct: p.bottomPct }; })
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        overlayModel = JSON.parse(raw);
        if (overlayModel.ok && overlayModel.paras.length === 3) break;
      }
      await sleep(150);
    }
    check('PDF 悬浮层：夹具解析出 3 个独立段落（贴下方/覆盖混合场景）',
      !!overlayModel && overlayModel.ok === true && overlayModel.paras.length === 3,
      JSON.stringify(overlayModel && overlayModel.paras.map((p) => p.text)));
    const overlayTabId = await pdfTabIdOf(overlayViewer);
    const overlayAllTrigger = await swSendPdfMessage(swPdfSession, {
      action: 'trigger-page-translate-all', _targetTabId: overlayTabId,
    });
    check('PDF 悬浮层：已触发「翻译本页」',
      !!overlayAllTrigger && overlayAllTrigger.lastError === null, JSON.stringify(overlayAllTrigger));
    const readOverlayLayout = async () => {
      const raw = await overlayViewer.eval(`(function(){
        var page = document.querySelector('#viewerContainer .page[data-page-number="1"]');
        if (!page) return JSON.stringify({ ok: false, reason: 'NO_PAGE' });
        var pr = page.getBoundingClientRect();
        var cs = getComputedStyle(page);
        var bl = parseFloat(cs.borderLeftWidth) || 0;
        var bt = parseFloat(cs.borderTopWidth) || 0;
        var br = parseFloat(cs.borderRightWidth) || 0;
        var bb = parseFloat(cs.borderBottomWidth) || 0;
        var cw = pr.width - bl - br;
        var ch = pr.height - bt - bb;
        var nodes = Array.prototype.slice.call(page.querySelectorAll('.ai-pdf-translation'));
        return JSON.stringify({
          ok: true,
          scale: window.PDFViewerApplication ? window.PDFViewerApplication.pdfViewer.currentScale : 0,
          page: { width: cw, height: ch },
          boxes: nodes.map(function(b){
            var r = b.getBoundingClientRect();
            var rel = b.__aiPdfRel || null;
            return {
              key: b.getAttribute('data-key') || '',
              mode: b.getAttribute('data-mode') || '',
              collapsed: b.getAttribute('data-pdf-collapsed') === 'true',
              text: String(b.textContent || ''),
              rect: {
                left: r.left - pr.left - bl, top: r.top - pr.top - bt,
                right: r.right - pr.left - bl, bottom: r.bottom - pr.top - bt,
                width: r.width, height: r.height
              },
              rel: rel ? {
                topPct: rel.topPct, bottomPct: rel.bottomPct,
                leftPct: rel.leftPct, widthPct: rel.widthPct
              } : null
            };
          })
        });
      })()`);
      if (typeof raw !== 'string' || !raw.startsWith('{')) return null;
      return JSON.parse(raw);
    };
    const validateOverlayLayout = (layout) => {
      if (!layout || layout.ok !== true) return { ok: false, issues: ['no-layout'] };
      const issues = [];
      const W = layout.page.width;
      const H = layout.page.height;
      const boxes = layout.boxes || [];
      if (boxes.length !== 3) issues.push(`count=${boxes.length}`);
      boxes.forEach((b, i) => {
        if (!b.rel) issues.push(`${i}:no-rel`);
        if (b.collapsed) issues.push(`${i}:collapsed`);
        if (!(b.rect.width > 0 && b.rect.height > 0)) issues.push(`${i}:empty-rect`);
        if (b.mode !== 'below' && b.mode !== 'cover') issues.push(`${i}:mode=${b.mode}`);
        if (b.rect.left < -1 || b.rect.right > W + 1 ||
            b.rect.top < -1 || b.rect.bottom > H + 1) {
          issues.push(`${i}:bounds=${JSON.stringify(b.rect)} page=${W}x${H}`);
        }
        if (b.rel) {
          if (b.mode === 'below') {
            const exp = (b.rel.bottomPct / 100) * H + 3;
            if (Math.abs(b.rect.top - exp) > 2.5) {
              issues.push(`${i}:below-anchor ${b.rect.top.toFixed(1)} vs ${exp.toFixed(1)}`);
            }
          } else if (b.mode === 'cover') {
            const exp = (b.rel.topPct / 100) * H;
            if (Math.abs(b.rect.top - exp) > 2.5) {
              issues.push(`${i}:cover-anchor ${b.rect.top.toFixed(1)} vs ${exp.toFixed(1)}`);
            }
            if (b.rect.bottom < (b.rel.topPct / 100) * H - 1) {
              issues.push(`${i}:cover-not-covering-paragraph`);
            }
          }
        }
      });
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i].rect;
          const b = boxes[j].rect;
          const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ox > 1 && oy > 1) issues.push(`overlap ${i}-${j} ${ox.toFixed(1)}x${oy.toFixed(1)}`);
        }
      }
      return {
        ok: issues.length === 0,
        issues,
        modes: boxes.map((b) => b.mode),
        keys: boxes.map((b) => b.key),
        modeByKey: boxes.reduce((acc, b) => { acc[b.key] = b.mode; return acc; }, {}),
        scale: layout.scale,
        pageW: W,
        pageH: H,
        sumTop: boxes.reduce((sum, b) => sum + b.rect.top, 0),
      };
    };
    let overlayLayout0 = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const layout = await readOverlayLayout();
      if (layout && layout.boxes && layout.boxes.length === 3 &&
          layout.boxes.every((b) => b.text.includes('[译]'))) {
        const v = validateOverlayLayout(layout);
        if (v.ok) { overlayLayout0 = { layout, v }; break; }
        overlayLayout0 = { layout, v };
      }
    }
    const overlayBaseV = validateOverlayLayout(overlayLayout0 && overlayLayout0.layout);
    check('PDF 悬浮层：初始尺寸下贴下方与覆盖浮层都锚定段落、互不重叠且不越界',
      !!overlayLayout0 && overlayBaseV.ok === true &&
        overlayBaseV.modes.includes('below') && overlayBaseV.modes.includes('cover'),
      JSON.stringify({ validation: overlayBaseV, boxes: overlayLayout0 && overlayLayout0.layout &&
        overlayLayout0.layout.boxes.map((b) => ({ mode: b.mode, rect: b.rect, rel: b.rel })) }));
    const baseOverlayScale = overlayLayout0 && overlayLayout0.layout ? overlayLayout0.layout.scale : 1;
    const overlayModesBase = overlayBaseV.modeByKey || {};
    const zoomTargets = [
      Math.round(baseOverlayScale * 1.4 * 1000) / 1000,
      Math.round(baseOverlayScale * 0.75 * 1000) / 1000,
    ];
    let prevOverlayPageW = overlayLayout0 && overlayLayout0.layout ? overlayLayout0.layout.page.width : 0;
    for (const targetScale of zoomTargets) {
      await overlayViewer.eval(`(function(){
        window.PDFViewerApplication.pdfViewer.currentScale = ${targetScale};
        return String(window.PDFViewerApplication.pdfViewer.currentScale);
      })()`);
      let zoomResult = null;
      for (let i = 0; i < 80; i++) {
        await sleep(150);
        const layout = await readOverlayLayout();
        if (!layout || !layout.boxes || layout.boxes.length !== 3) continue;
        if (Math.abs(layout.page.width - prevOverlayPageW) < 1) continue;
        const v = validateOverlayLayout(layout);
        if (v.ok) {
          zoomResult = { layout, v };
          break;
        }
        zoomResult = { layout, v };
      }
      const zoomLayout = zoomResult && zoomResult.layout;
      const zoomValidation = validateOverlayLayout(zoomLayout);
      const modesStable = zoomLayout && zoomLayout.boxes.length === 3 &&
        zoomLayout.boxes.every((b) => overlayModesBase[b.key] === b.mode);
      check(`PDF 悬浮层：缩放到 ${targetScale} 后浮层仍锚定原段落、互不重叠且不越界（模式保持）`,
        !!zoomResult && zoomValidation.ok === true && modesStable === true &&
          Math.abs(zoomLayout.page.width - prevOverlayPageW) > 1 &&
          Math.abs(zoomValidation.sumTop - overlayBaseV.sumTop) > 5,
        JSON.stringify({ validation: zoomValidation, modesStable: modesStable,
          pageW: zoomLayout && zoomLayout.page.width, basePageW: prevOverlayPageW,
          boxes: zoomLayout && zoomLayout.boxes.map((b) => ({ mode: b.mode, rect: b.rect, rel: b.rel })) }));
      if (zoomLayout) prevOverlayPageW = zoomLayout.page.width;
    }
    await cdp.send('Target.closeTarget', { targetId: overlayViewer.targetId });

    // (6.2.3) 去水印：高清 OCR 只在水印区域洗白；浅灰正文/表格线保留；重复渲染统计不虚高
    const wmViewer = await openPdfViewer('/watermarked.pdf', {
      initScript: 'window.__pdfRemoveWatermark = true;',
    });
    check('PDF 去水印：夹具页已加载且脚本已注入',
      wmViewer.ready === true, JSON.stringify(wmViewer.state));
    let wmInitial = null;
    for (let i = 0; i < 80; i++) {
      await sleep(200);
      const raw = await wmViewer.eval(`(function(){
        var stats = typeof window.__watermarkStats === 'function' ? window.__watermarkStats() : null;
        var page = document.querySelector('#viewerContainer .page[data-page-number="1"]');
        var canvas = page ? page.querySelector('canvas:not(.ai-wm-overlay)') : null;
        var overlay = page ? page.querySelector('canvas.ai-wm-overlay') : null;
        var spans = page ? Array.prototype.slice.call(page.querySelectorAll('.textLayer span')).map(function(sp){
          var r = sp.getBoundingClientRect();
          return {
            text: String(sp.textContent || ''),
            visibility: getComputedStyle(sp).visibility,
            w: r.width, h: r.height
          };
        }) : [];
        return JSON.stringify({
          stats: stats,
          canvasW: canvas ? canvas.width : 0,
          canvasH: canvas ? canvas.height : 0,
          overlayW: overlay ? overlay.width : 0,
          overlayH: overlay ? overlay.height : 0,
          pageW: page ? page.getBoundingClientRect().width : 0,
          spans: spans
        });
      })()`);
      if (typeof raw === 'string' && raw.startsWith('{')) {
        wmInitial = JSON.parse(raw);
        if (wmInitial.stats && wmInitial.stats.docHasWatermark === true &&
            wmInitial.stats.maskedPages >= 1 && wmInitial.stats.maskedPixels > 0 &&
            wmInitial.overlayW === wmInitial.canvasW && wmInitial.overlayW > 0) break;
      }
    }
    check('PDF 去水印：水印识别生效（学到 CONFIDENTIAL 字符串、唯一页数=1、像素数>0）',
      !!wmInitial && wmInitial.stats && wmInitial.stats.enabled === true &&
        wmInitial.stats.docHasWatermark === true &&
        Array.isArray(wmInitial.stats.watermarkStrings) &&
        wmInitial.stats.watermarkStrings.some((s) => String(s).toUpperCase() === WATERMARK_TEXT) &&
        wmInitial.stats.maskedPages === 1 &&
        wmInitial.stats.maskedPixels > 0 &&
        Array.isArray(wmInitial.stats.errors) && wmInitial.stats.errors.length === 0,
      JSON.stringify(wmInitial && { stats: wmInitial.stats, spans: wmInitial.spans && wmInitial.spans.slice(0, 8) }));
    const wmSpans = (wmInitial && wmInitial.spans) || [];
    check('PDF 去水印：文本层水印 span 仍可用于计算遮罩区域（可隐藏但保留几何）',
      wmSpans.some((sp) => String(sp.text).includes(WATERMARK_TEXT) && sp.w > 0 && sp.h > 0),
      JSON.stringify(wmSpans.slice(0, 12)));

    const wmHiResRaw = await wmViewer.eval(`(async function(){
      var pageEl = document.querySelector('#viewerContainer .page[data-page-number="1"]');
      if (!pageEl) return JSON.stringify({ ok: false, reason: 'NO_PAGE' });
      var pageRect = pageEl.getBoundingClientRect();
      var stats = window.__watermarkStats();
      var keys = (stats.watermarkStrings || []).map(function(k){
        return WatermarkKit.normalizeString(k);
      }).filter(Boolean);
      var spans = Array.prototype.slice.call(pageEl.querySelectorAll('.textLayer span'));
      var cssRegions = [];
      spans.forEach(function(sp){
        var t = WatermarkKit.normalizeString(sp.textContent || '');
        if (!t) return;
        var hit = keys.some(function(k){ return t === k || t.indexOf(k) !== -1; });
        if (!hit) return;
        var r = sp.getBoundingClientRect();
        if (!r.width || !r.height) return;
        var x0 = Math.max(0, r.left - pageRect.left);
        var y0 = Math.max(0, r.top - pageRect.top);
        var x1 = Math.min(pageRect.width, r.right - pageRect.left);
        var y1 = Math.min(pageRect.height, r.bottom - pageRect.top);
        if (x1 <= x0 || y1 <= y0) return;
        cssRegions.push({ x0: x0, y0: y0, x1: x1, y1: y1 });
      });
      function requestHiRes(rect, factor){
        return new Promise(function(resolve, reject){
          var root = document.documentElement;
          root.removeAttribute('data-ai-pdf-hires-out');
          function onResult(){
            document.removeEventListener('ai-translator:pdf-hires-result', onResult);
            try {
              var payload = JSON.parse(root.getAttribute('data-ai-pdf-hires-out') || '{}');
              if (!payload.ok) reject(new Error(payload.error || 'hi-res failed'));
              else resolve(payload);
            } catch (e) { reject(e); }
          }
          document.addEventListener('ai-translator:pdf-hires-result', onResult);
          root.setAttribute('data-ai-pdf-hires-req', JSON.stringify({
            pageNumber: 1, rect: rect, factor: factor
          }));
          document.dispatchEvent(new Event('ai-translator:pdf-hires-request'));
        });
      }
      function loadImageData(dataUrl){
        return new Promise(function(resolve, reject){
          var img = new Image();
          img.onload = function(){
            var c = document.createElement('canvas');
            c.width = img.naturalWidth;
            c.height = img.naturalHeight;
            var ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            resolve({
              width: c.width, height: c.height,
              data: ctx.getImageData(0, 0, c.width, c.height).data
            });
          };
          img.onerror = function(){ reject(new Error('image decode failed')); };
          img.src = dataUrl;
        });
      }
      var borderLeft = pageEl.clientLeft || 0;
      var borderTop = pageEl.clientTop || 0;
      var contentW = pageEl.clientWidth || Math.max(0, pageRect.width - borderLeft * 2);
      var contentH = pageEl.clientHeight || Math.max(0, pageRect.height - borderTop * 2);
      var fullRect = { left: borderLeft, top: borderTop, width: contentW, height: contentH };
      var factor = 2;
      window.__pdfRemoveWatermark = false;
      var basePayload = await requestHiRes(fullRect, factor);
      window.__pdfRemoveWatermark = true;
      var enabledPayload = await requestHiRes(fullRect, factor);
      var baseImg = await loadImageData(basePayload.dataUrl);
      var enabledImg = await loadImageData(enabledPayload.dataUrl);
      var w = baseImg.width, h = baseImg.height;
      if (enabledImg.width !== w || enabledImg.height !== h) {
        return JSON.stringify({
          ok: false, reason: 'dimension-mismatch',
          base: [w, h], enabled: [enabledImg.width, enabledImg.height]
        });
      }
      var f = enabledPayload.factor || factor;
      var regions = WatermarkKit.mapRegionsToCanvas(cssRegions, {
        selectionLeft: borderLeft, selectionTop: borderTop, scaleX: f, scaleY: f,
        canvasWidth: w, canvasHeight: h
      });
      function inAnyRegion(x, y, pad){
        for (var i = 0; i < regions.length; i++){
          var r = regions[i];
          if (x >= r.x0 - pad && x < r.x1 + pad && y >= r.y0 - pad && y < r.y1 + pad) return true;
        }
        return false;
      }
      var bd = baseImg.data, ed = enabledImg.data;
      var changedCount = 0, changedInside = 0, changedOutside = 0, changedOutsidePad = 0;
      for (var y = 0; y < h; y++){
        for (var x = 0; x < w; x++){
          var i = (y * w + x) * 4;
          var diff = Math.max(
            Math.abs(bd[i] - ed[i]), Math.abs(bd[i + 1] - ed[i + 1]), Math.abs(bd[i + 2] - ed[i + 2]));
          if (diff <= 8) continue;
          changedCount++;
          if (inAnyRegion(x, y, 0)) changedInside++; else changedOutside++;
          if (!inAnyRegion(x, y, 12)) changedOutsidePad++;
        }
      }
      var kx = contentW / ${WATERMARK_PDF.width};
      var ky = contentH / ${WATERMARK_PDF.height};
      var gr = ${JSON.stringify(WATERMARK_PDF.grayRect)};
      var grayCss = {
        left: gr.x * kx,
        top: (${WATERMARK_PDF.height} - (gr.y + gr.h)) * ky,
        width: gr.w * kx,
        height: gr.h * ky
      };
      var grayCanvas = {
        x0: Math.max(0, Math.floor(grayCss.left * f)),
        y0: Math.max(0, Math.floor(grayCss.top * f)),
        x1: Math.min(w, Math.ceil((grayCss.left + grayCss.width) * f)),
        y1: Math.min(h, Math.ceil((grayCss.top + grayCss.height) * f))
      };
      function regionStats(rect){
        var baseGray = 0, enabledGray = 0, changed = 0, maxDiff = 0, same = 0;
        for (var yy = rect.y0; yy < rect.y1; yy++){
          for (var xx = rect.x0; xx < rect.x1; xx++){
            var idx = (yy * w + xx) * 4;
            var r0 = bd[idx], g0 = bd[idx + 1], b0 = bd[idx + 2];
            var r1 = ed[idx], g1 = ed[idx + 1], b1 = ed[idx + 2];
            var d = Math.max(Math.abs(r0 - r1), Math.abs(g0 - g1), Math.abs(b0 - b1));
            if (d > 10) changed++;
            if (d > maxDiff) maxDiff = d;
            var mx0 = Math.max(r0, g0, b0), mn0 = Math.min(r0, g0, b0);
            if (mx0 >= 140 && mx0 <= 235 && mx0 - mn0 <= 12) baseGray++;
            var mx1 = Math.max(r1, g1, b1), mn1 = Math.min(r1, g1, b1);
            if (mx1 >= 140 && mx1 <= 235 && mx1 - mn1 <= 12) enabledGray++;
            if (r0 === r1 && g0 === g1 && b0 === b1) same++;
          }
        }
        return {
          baseGray: baseGray, enabledGray: enabledGray, changed: changed,
          maxDiff: maxDiff, same: same,
          area: (rect.x1 - rect.x0) * (rect.y1 - rect.y0),
          rect: rect
        };
      }
      var grayStats = regionStats(grayCanvas);
      var labelSpans = spans.filter(function(sp){
        return /Light gray table label/.test(sp.textContent || '');
      });
      var labelRects = labelSpans.map(function(sp){
        var r = sp.getBoundingClientRect();
        return {
          x0: Math.max(0, Math.floor((r.left - pageRect.left - borderLeft) * f)),
          y0: Math.max(0, Math.floor((r.top - pageRect.top - borderTop) * f)),
          x1: Math.min(w, Math.ceil((r.right - pageRect.left - borderLeft) * f)),
          y1: Math.min(h, Math.ceil((r.bottom - pageRect.top - borderTop) * f))
        };
      });
      var labelAgg = { baseGray: 0, enabledGray: 0, changed: 0, maxDiff: 0, same: 0, area: 0 };
      labelRects.forEach(function(r){
        var s = regionStats(r);
        labelAgg.baseGray += s.baseGray;
        labelAgg.enabledGray += s.enabledGray;
        labelAgg.changed += s.changed;
        labelAgg.maxDiff = Math.max(labelAgg.maxDiff, s.maxDiff);
        labelAgg.same += s.same;
        labelAgg.area += s.area;
      });
      return JSON.stringify({
        ok: true,
        width: w, height: h, factor: f,
        pageCss: { width: contentW, height: contentH, borderLeft: borderLeft, borderTop: borderTop },
        cssRegionCount: cssRegions.length,
        regions: regions,
        changedCount: changedCount,
        changedInside: changedInside,
        changedOutside: changedOutside,
        changedOutsidePad: changedOutsidePad,
        gray: grayStats,
        label: labelAgg,
        labelSpanCount: labelSpans.length
      });
    })()`);
    const wmHiRes = typeof wmHiResRaw === 'string' && wmHiResRaw.startsWith('{')
      ? JSON.parse(wmHiResRaw) : null;
    check('PDF 去水印 · 高清 OCR：水印区域内浅色中性像素被洗白（区域映射非空且确有改动）',
      !!wmHiRes && wmHiRes.ok === true &&
        wmHiRes.cssRegionCount > 0 && wmHiRes.regions.length > 0 &&
        wmHiRes.changedCount > 0 && wmHiRes.changedInside > 0,
      JSON.stringify(wmHiRes && { ...wmHiRes, regions: wmHiRes.regions.slice(0, 4) }));
    check('PDF 去水印 · 高清 OCR：洗白严格限制在水印区域内（选区内的浅灰表格线与正文保持原样）',
      !!wmHiRes && wmHiRes.ok === true &&
        wmHiRes.changedOutsidePad === 0 &&
        wmHiRes.gray.area > 0 && wmHiRes.gray.baseGray > 200 &&
        wmHiRes.gray.changed === 0 &&
        wmHiRes.gray.enabledGray >= wmHiRes.gray.baseGray * 0.95 &&
        wmHiRes.labelSpanCount > 0 && wmHiRes.label.baseGray > 20 &&
        wmHiRes.label.changed === 0,
      JSON.stringify(wmHiRes && {
        changedCount: wmHiRes.changedCount, changedInside: wmHiRes.changedInside,
        changedOutside: wmHiRes.changedOutside, changedOutsidePad: wmHiRes.changedOutsidePad,
        gray: wmHiRes.gray, label: wmHiRes.label, labelSpanCount: wmHiRes.labelSpanCount,
        regions: wmHiRes.regions.slice(0, 4), pageCss: wmHiRes.pageCss,
        width: wmHiRes.width, height: wmHiRes.height
      }));

    const readWmRenderState = async () => {
      const raw = await wmViewer.eval(`(function(){
        var page = document.querySelector('#viewerContainer .page[data-page-number="1"]');
        var canvas = page ? page.querySelector('canvas:not(.ai-wm-overlay)') : null;
        var overlay = page ? page.querySelector('canvas.ai-wm-overlay') : null;
        var overlayOpaque = 0;
        if (overlay && overlay.width && overlay.height) {
          try {
            var ctx = overlay.getContext('2d', { willReadFrequently: true });
            var img = ctx.getImageData(0, 0, overlay.width, overlay.height);
            for (var i = 3; i < img.data.length; i += 4) {
              if (img.data[i] > 0) overlayOpaque++;
            }
          } catch (e) {}
        }
        return JSON.stringify({
          scale: window.PDFViewerApplication ? window.PDFViewerApplication.pdfViewer.currentScale : 0,
          canvasW: canvas ? canvas.width : 0,
          canvasH: canvas ? canvas.height : 0,
          overlayW: overlay ? overlay.width : 0,
          overlayH: overlay ? overlay.height : 0,
          overlayOpaque: overlayOpaque,
          pageW: page ? page.getBoundingClientRect().width : 0,
          stats: typeof window.__watermarkStats === 'function' ? window.__watermarkStats() : null
        });
      })()`);
      if (typeof raw !== 'string' || !raw.startsWith('{')) return null;
      return JSON.parse(raw);
    };
    const wmBaseScale = wmInitial ? await wmViewer.eval(
      `String(window.PDFViewerApplication.pdfViewer.currentScale)`) : '1';
    const wmBaseScaleNum = Number(wmBaseScale);
    let wmRenderState = await readWmRenderState();
    const wmInitialPixels = wmRenderState && wmRenderState.stats ? wmRenderState.stats.maskedPixels : 0;
    const wmZoomScale = Math.round(wmBaseScaleNum * 1.35 * 1000) / 1000;
    const transitionWmScale = async (targetScale, oldCanvasW) => {
      await wmViewer.eval(`(function(){
        window.PDFViewerApplication.pdfViewer.currentScale = ${targetScale};
        return String(window.PDFViewerApplication.pdfViewer.currentScale);
      })()`);
      let state = null;
      for (let i = 0; i < 80; i++) {
        await sleep(150);
        state = await readWmRenderState();
        if (!state) continue;
        if (state.canvasW > 0 && state.canvasW !== oldCanvasW &&
            state.overlayW === state.canvasW && state.overlayH === state.canvasH &&
            state.overlayOpaque > 0 &&
            state.stats && state.stats.maskedPixels > 0) {
          break;
        }
      }
      await sleep(300);
      const settled = await readWmRenderState();
      return settled || state;
    };
    let wmRepeatOk = true;
    let wmRepeatDetail = [];
    let lastWmCanvasW = wmRenderState ? wmRenderState.canvasW : 0;
    let wmZoomPixels = 0;
    for (let round = 0; round < 2; round++) {
      const zoomState = await transitionWmScale(wmZoomScale, lastWmCanvasW);
      const zoomPages = zoomState && zoomState.stats ? zoomState.stats.maskedPages : -1;
      const zoomPixels = zoomState && zoomState.stats ? zoomState.stats.maskedPixels : -1;
      if (!zoomState || zoomState.overlayOpaque <= 0 || zoomPages !== 1 || zoomPixels <= 0) wmRepeatOk = false;
      if (round === 0) wmZoomPixels = zoomPixels;
      else if (Math.abs(zoomPixels - wmZoomPixels) > Math.max(4, wmZoomPixels * 0.01)) wmRepeatOk = false;
      wmRepeatDetail.push({ phase: 'zoom-' + round, pages: zoomPages, pixels: zoomPixels,
        canvasW: zoomState && zoomState.canvasW, overlayOpaque: zoomState && zoomState.overlayOpaque });
      lastWmCanvasW = zoomState ? zoomState.canvasW : lastWmCanvasW;

      const baseState = await transitionWmScale(wmBaseScaleNum, lastWmCanvasW);
      const basePages = baseState && baseState.stats ? baseState.stats.maskedPages : -1;
      const basePixels = baseState && baseState.stats ? baseState.stats.maskedPixels : -1;
      if (!baseState || baseState.overlayOpaque <= 0 || basePages !== 1 ||
          Math.abs(basePixels - wmInitialPixels) > Math.max(4, wmInitialPixels * 0.01)) {
        wmRepeatOk = false;
      }
      wmRepeatDetail.push({ phase: 'base-' + round, pages: basePages, pixels: basePixels,
        expectedBasePixels: wmInitialPixels, canvasW: baseState && baseState.canvasW,
        overlayOpaque: baseState && baseState.overlayOpaque });
      lastWmCanvasW = baseState ? baseState.canvasW : lastWmCanvasW;
    }
    check('PDF 去水印：同一页多次缩放/重渲染后唯一页数仍为 1，像素数按页替换不累加且遮罩仍生效',
      wmRepeatOk === true,
      JSON.stringify({ initialPixels: wmInitialPixels, rounds: wmRepeatDetail }));
    await cdp.send('Target.closeTarget', { targetId: wmViewer.targetId });

    // (6.3.1) PDF FAB 菜单：文本层「翻译本页」/「还原 PDF 译文」（原 pdf-experience 源码守卫 → e2e）
    const swFabPdfSession = await attachSwSessionForPdf();
    const setPdfFabConfig = async (value) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `chrome.storage.sync.set({ showPageTranslateFab: ${value} }).then(function(){ return 'ok'; })`,
        returnByValue: true,
        awaitPromise: true,
      }, swFabPdfSession);
      return res.result?.result?.value;
    };
    check('PDF FAB：开启 showPageTranslateFab 配置', (await setPdfFabConfig(true)) === 'ok');
    const fabPdfViewer = await openPdfViewer('/test.pdf');
    let fabPdfReady = false;
    for (let i = 0; i < 60; i++) {
      await sleep(200);
      if ((await fabPdfViewer.eval(`!!document.querySelector('.ai-translate-fab')`)) === true) {
        fabPdfReady = true;
        break;
      }
    }
    check('PDF FAB：配置开启后 PDF 页出现悬浮按钮',
      fabPdfViewer.ready === true && fabPdfReady === true,
      JSON.stringify({ ready: fabPdfViewer.ready, fab: fabPdfReady }));
    const fabPdfMenuRaw = await fabPdfViewer.eval(`(function(){
      var fab = document.querySelector('.ai-translate-fab');
      if (!fab) return JSON.stringify({ ok: false, reason: 'NO_FAB' });
      fab.click();
      var menu = document.querySelector('.ai-fab-menu');
      var labels = menu ? [].map.call(menu.querySelectorAll('.ai-fab-menu-label'), function(el){ return el.textContent; }) : [];
      var items = menu ? [].slice.call(menu.querySelectorAll('.ai-fab-menu-item')) : [];
      var target = items.find(function(it){ return String(it.textContent).indexOf('翻译本页') >= 0; });
      if (target) target.click();
      return JSON.stringify({ ok: true, labels: labels, clicked: !!target });
    })()`);
    const fabPdfMenu = typeof fabPdfMenuRaw === 'string' && fabPdfMenuRaw.startsWith('{')
      ? JSON.parse(fabPdfMenuRaw) : null;
    check('PDF FAB：菜单提供「翻译本页」与「还原 PDF 译文」并可点击',
      !!fabPdfMenu && fabPdfMenu.ok === true &&
        fabPdfMenu.labels.includes('翻译本页') &&
        fabPdfMenu.labels.includes('还原 PDF 译文') &&
        fabPdfMenu.clicked === true,
      JSON.stringify(fabPdfMenu));
    let fabPdfOverlays = 0;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const count = Number(await fabPdfViewer.eval(`document.querySelectorAll('.ai-pdf-translation').length`));
      if (count > 0) { fabPdfOverlays = count; break; }
    }
    check('PDF FAB：点击「翻译本页」产出原位译文浮层', fabPdfOverlays > 0, `overlays=${fabPdfOverlays}`);
    const fabPdfRevertRaw = await fabPdfViewer.eval(`(function(){
      var fab = document.querySelector('.ai-translate-fab');
      if (!fab) return JSON.stringify({ ok: false, reason: 'NO_FAB' });
      fab.click();
      var menu = document.querySelector('.ai-fab-menu');
      var items = menu ? [].slice.call(menu.querySelectorAll('.ai-fab-menu-item')) : [];
      var target = items.find(function(it){ return String(it.textContent).indexOf('还原 PDF 译文') >= 0; });
      if (target) target.click();
      return JSON.stringify({ ok: true, clicked: !!target });
    })()`);
    const fabPdfRevert = typeof fabPdfRevertRaw === 'string' && fabPdfRevertRaw.startsWith('{')
      ? JSON.parse(fabPdfRevertRaw) : null;
    let fabPdfAfterRevert = -1;
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      fabPdfAfterRevert = Number(await fabPdfViewer.eval(`document.querySelectorAll('.ai-pdf-translation').length`));
      if (fabPdfAfterRevert === 0) break;
    }
    check('PDF FAB：点击「还原 PDF 译文」清除全部浮层',
      !!fabPdfRevert && fabPdfRevert.ok === true && fabPdfRevert.clicked === true &&
        fabPdfAfterRevert === 0,
      JSON.stringify({ revert: fabPdfRevert, overlays: fabPdfAfterRevert }));
    await cdp.send('Target.closeTarget', { targetId: fabPdfViewer.targetId });
    check('PDF FAB：恢复 showPageTranslateFab 默认关闭配置', (await setPdfFabConfig(false)) === 'ok');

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
    fixture.server.close();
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
