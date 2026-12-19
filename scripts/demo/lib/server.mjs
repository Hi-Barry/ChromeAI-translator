/**
 * Demo fixture server：原创演示文章 / 扫描件预览页 / 双栏规格书 PDF / OpenAI 兼容 mock API。
 *
 * 全部内容为演示原创，不依赖真实网络与 API Key；请求记录只留在内存里，
 * 不把任何用户文本写进控制台（与扩展的隐私约定一致）。
 */
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEMO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CAPTURE_DIR = path.join(DEMO_DIR, '.capture');
const TITLE_IMAGE_PATH = path.join(DEMO_DIR, 'fixtures', 'spec-title.jpg');

export const DEMO = {
  article: {
    kicker: 'FIELD NOTES · ISSUE 12',
    title: 'The Quiet Mechanics of a Calm Interface',
    meta: 'By Mara Lin · 8 min read · March 2026',
    lead: 'A calm interface does not ask for attention. It waits, appears at the right moment, and then gets out of the way, leaving the reader free to stay with what matters.',
    h2a: 'Designing for the pause',
    calmPlain:
      'When streamOutput is on, a translation can begin before the model has finished thinking. The text arrives in small pieces, so reading starts sooner and the wait feels shorter.',
    quote: 'Good tools feel less like software and more like a well-kept desk.',
    p2: 'Everything you need is within reach, everything else is out of sight, and nothing shouts for attention before you ask for it.',
    h2b: 'Three habits worth keeping',
    li1: 'Make the default state quiet.',
    li2: 'Let progress be visible, but never loud.',
    li3: 'Offer one clear next step instead of five clever options.',
    closing:
      'These habits sound small, yet they decide whether a tool feels calm or demanding. The difference shows up in the first five seconds of use, long before anyone reads the feature list.',
    footer: '© 2026 Northstar Journal · Independent notes on tools and attention.',
  },
  sidepanel: {
    source: 'Calm tools earn trust by staying out of the way. A translation should feel like turning a page, not opening a new tab.',
  },
  scan: {
    source: [
      'Readers keep returning to tools that stay',
      'quiet until they are needed. When a',
      'translation appears in place, reading',
      'continues without breaking the thread',
      'of attention.',
    ],
    translation: [
      '备忘录',
      '致：产品团队',
      '来自：研究组',
      '日期：2026 年 3 月 12 日',
      '主题：不打扰阅读的工具',
      '',
      '读者总会回到那些安静、只在需要时出现的工具。当译文出现在原位，阅读得以继续，注意力的线索不会被打断。',
    ].join('\n'),
  },
  pdf: {
    title: 'Quiet Power Controller',
    subtitle: 'Field Specification · NW-204',
    paragraphs: [
      {
        lines: [
          'The controller is designed to stay quiet while it is',
          'working. Status is reported through a single soft',
          'indicator, and the display wakes only when a person',
          'is standing in front of the panel.',
        ],
        zh: '控制器在工作时始终保持安静。状态只通过一枚柔和的指示灯呈现，屏幕也只在有人站到面板前时才会亮起。',
      },
      {
        lines: [
          'During a power event the controller records the last',
          'thirty seconds of measurements. Each record includes',
          'voltage, current and temperature so that a technician',
          'can reconstruct the sequence later.',
        ],
        zh: '发生供电异常时，控制器会记录最后三十秒的测量数据。每条记录都包含电压、电流和温度，方便技术人员事后还原事件经过。',
      },
      {
        lines: [
          'Firmware updates are delivered as signed packages.',
          'The device verifies the signature before writing',
          'anything to flash, and it keeps the previous image',
          'available for a single-button rollback.',
        ],
        zh: '固件更新以带签名的安装包形式下发。设备会先验证签名，再写入闪存，同时保留上一版镜像，只需按一下按钮即可回滚。',
      },
      {
        lines: [
          'If a sensor stops responding the controller marks the',
          'channel as unavailable instead of showing a stale',
          'value. The display explains which channel is missing',
          'and what to check first.',
        ],
        zh: '如果某个传感器不再响应，控制器会将该通道标记为不可用，而不是继续显示过期数值。屏幕会说明缺失的是哪个通道，以及应当先检查什么。',
      },
    ],
    page2Paragraphs: [
      {
        lines: [
          'The enclosure is rated for outdoor use and is sealed',
          'against dust and rain. Service access is limited to',
          'two fasteners on the lower panel, so a technician can',
          'open the unit without removing it from the wall.',
        ],
        zh: '外壳适用于户外环境，可防尘防雨。检修只需拆下下面板上的两颗紧固件，技术人员无需将设备从墙上取下。',
      },
      {
        lines: [
          'All measurements are time-stamped at the source.',
          'When the network is unavailable the controller keeps',
          'records locally and forwards them after the link is',
          'restored, without losing their original order.',
        ],
        zh: '所有测量数据都在源头打上时间戳。网络不可用时，控制器会在本地保留记录，并在链路恢复后按原顺序转发。',
      },
    ],
  },
};

// 文本匹配表：先匹配更具体的条目，再走兜底。
// 含内联 <code> 的块在扩展侧会被替换成 [[c0]] 占位符，因此这里保留同样的占位符。
const TEXT_RULES = [
  {
    id: 'lead',
    match: /A calm interface does not ask for attention/i,
    zh: '平静的界面从不索取注意力。它静静等待，在恰当的时刻出现，然后悄然退场，把注意力完整地还给读者。',
    think: true,
    stream: true,
  },
  {
    id: 'calm',
    match: /When \[\[c0\]\] is on.*?translation can begin/i,
    zh: '开启 [[c0]] 后，模型还没结束思考，译文就可以先出现。文字一小段一小段地抵达，阅读更早开始，等待也显得更短。',
    stream: true,
  },
  { id: 'calm-no-code', match: /^When streamOutput is on/i, zh: '开启 streamOutput 后，模型还没结束思考，译文就可以先出现。文字一小段一小段地抵达，阅读更早开始，等待也显得更短。', stream: true },
  { id: 'title', match: /The Quiet Mechanics of a Calm Interface/i, zh: '好界面的安静机制' },
  { id: 'kicker', match: /FIELD NOTES · ISSUE 12/i, zh: '现场笔记 · 第 12 期' },
  { id: 'meta', match: /By Mara Lin · 8 min read/i, zh: '作者：Mara Lin · 阅读约 8 分钟 · 2026 年 3 月' },
  { id: 'h2a', match: /Designing for the pause/i, zh: '为停顿而设计' },
  { id: 'quote', match: /Good tools feel less like software/i, zh: '好的工具不像软件，更像一张收拾得当的书桌。' },
  { id: 'p2', match: /Everything you need is within reach/i, zh: '需要的一切触手可及，其余的都藏在视线之外；在你开口之前，没有任何东西会大声争抢注意。' },
  { id: 'h2b', match: /Three habits worth keeping/i, zh: '三个值得保持的习惯' },
  { id: 'li1', match: /Make the default state quiet/i, zh: '让默认状态保持安静。' },
  { id: 'li2', match: /Let progress be visible, but never loud/i, zh: '让进展可见，但不必喧哗。' },
  { id: 'li3', match: /Offer one clear next step/i, zh: '给出一个清晰的下一步，而不是五个聪明的选项。' },
  { id: 'closing', match: /These habits sound small/i, zh: '这些习惯听起来很小，却决定了一个工具是从容还是咄咄逼人。差别会在使用的最初五秒里显现，远早于任何人去翻看功能列表。' },
  { id: 'footer', match: /Independent notes on tools and attention/i, zh: '© 2026 Northstar Journal · 关于工具与注意力的独立笔记' },
  { id: 'sidepanel', match: /Calm tools earn trust by staying out of the way/i, zh: '从容的工具靠不打扰来赢得信任。翻译应当像翻过一页纸，而不是又打开一个标签页。', stream: true },
  {
    id: 'pdf-title',
    match: /Quiet Power Controller/i,
    zh: '安静功率控制器',
  },
  { id: 'pdf-p1', match: /The controller is designed to stay quiet/i, zh: DEMO.pdf.paragraphs[0].zh },
  { id: 'pdf-p2', match: /During a power event the controller records/i, zh: DEMO.pdf.paragraphs[1].zh },
  { id: 'pdf-p3', match: /Firmware updates are delivered as signed packages/i, zh: DEMO.pdf.paragraphs[2].zh },
  { id: 'pdf-p4', match: /If a sensor stops responding/i, zh: DEMO.pdf.paragraphs[3].zh },
  { id: 'pdf-p5', match: /The enclosure is rated for outdoor use/i, zh: DEMO.pdf.page2Paragraphs[0].zh },
  { id: 'pdf-p6', match: /All measurements are time-stamped/i, zh: DEMO.pdf.page2Paragraphs[1].zh },
  { id: 'pdf-subtitle', match: /Field Specification · NW-204/i, zh: '现场规格书 · NW-204' },
];

const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

/** 按原文找演示译文；未命中时返回 null，由调用方决定兜底与记录。 */
export function translateDemoText(rawText) {
  const text = normalize(rawText);
  for (const rule of TEXT_RULES) {
    if (rule.match.test(text)) {
      return { id: rule.id, text: rule.zh, think: rule.think === true, stream: rule.stream === true };
    }
  }
  return null;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function articleHtml() {
  const a = DEMO.article;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(a.title)} — Northstar Journal</title>
<style>
  :root {
    --paper: #f7f2ea;
    --ink: #222a2e;
    --muted: #6f767b;
    --line: #e4dbcf;
    --accent: #c8522a;
    --teal: #1e6f68;
  }
  * { box-sizing: border-box; }
  html { scrollbar-width: none; }
  html::-webkit-scrollbar { width: 0; height: 0; }
  body {
    margin: 0;
    min-height: 100vh;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
    color: var(--ink);
    background:
      radial-gradient(900px 460px at 88% -12%, #ffe4d2 0%, rgba(255, 228, 210, 0) 62%),
      radial-gradient(760px 420px at -8% 26%, #e9f2ed 0%, rgba(233, 242, 237, 0) 64%),
      var(--paper);
    -webkit-font-smoothing: antialiased;
  }
  ::selection { background: #ffd9c2; color: #1f2428; }
  .topbar {
    height: 64px;
    padding: 0 46px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid rgba(34, 42, 46, 0.08);
    background: rgba(255, 252, 247, 0.62);
  }
  .brand {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    color: var(--ink);
    text-decoration: none;
    font-size: 15px;
    font-weight: 650;
    letter-spacing: 0.02em;
  }
  .brand svg { display: block; }
  .nav { display: flex; align-items: center; gap: 28px; }
  .nav a {
    color: #5f676b;
    text-decoration: none;
    font-size: 13.5px;
  }
  .subscribe {
    border: 0;
    border-radius: 999px;
    padding: 9px 18px;
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    color: #fff;
    background: linear-gradient(135deg, #c8522a, #e36e3c);
    box-shadow: 0 8px 18px -10px rgba(200, 82, 42, 0.7);
    cursor: pointer;
  }
  .article {
    width: 760px;
    margin: 48px auto 0;
    padding-bottom: 28px;
  }
  .kicker {
    font-size: 12.5px;
    font-weight: 700;
    letter-spacing: 0.16em;
    color: var(--accent);
    margin: 0 0 18px;
  }
  h1 {
    margin: 0 0 16px;
    font-family: Georgia, "Times New Roman", serif;
    font-weight: 600;
    font-size: 47px;
    line-height: 1.08;
    letter-spacing: -0.025em;
  }
  .meta {
    margin: 0 0 28px;
    color: var(--muted);
    font-size: 14px;
    letter-spacing: 0.01em;
  }
  .lead {
    margin: 0;
    font-family: Georgia, "Times New Roman", serif;
    font-size: 21.5px;
    line-height: 1.58;
    color: #30383c;
  }
  .rule {
    height: 1px;
    margin: 30px 0 28px;
    background: linear-gradient(90deg, var(--line), rgba(228, 219, 207, 0));
  }
  h2 {
    margin: 0 0 14px;
    font-family: Georgia, "Times New Roman", serif;
    font-weight: 600;
    font-size: 27px;
    letter-spacing: -0.012em;
  }
  p.body {
    margin: 0 0 18px;
    font-size: 17px;
    line-height: 1.75;
    color: #30383c;
  }
  code {
    font-family: Consolas, "SF Mono", monospace;
    font-size: 0.86em;
    background: #f0e7dc;
    color: #8a3c1f;
    padding: 2px 6px;
    border-radius: 6px;
  }
  .code-wrap {
    position: relative;
    margin: 4px 0 26px;
    border-radius: 14px;
    background: #20282b;
    border: 1px solid #2c363a;
    box-shadow: 0 18px 34px -26px rgba(20, 28, 31, 0.65);
    overflow: hidden;
  }
  .code-wrap::before {
    content: "";
    display: block;
    height: 30px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    background:
      radial-gradient(circle at 18px 15px, #ff8a6b 0 4px, transparent 4.5px),
      radial-gradient(circle at 36px 15px, #ffd166 0 4px, transparent 4.5px),
      radial-gradient(circle at 54px 15px, #8fd3a8 0 4px, transparent 4.5px);
  }
  pre {
    margin: 0;
    padding: 16px 20px 18px;
    color: #e9e3d9;
    font-family: Consolas, "SF Mono", monospace;
    font-size: 13.5px;
    line-height: 1.65;
    overflow: hidden;
  }
  pre code { background: none; color: inherit; padding: 0; font-size: inherit; }
  .copy-btn {
    position: absolute;
    top: 6px;
    right: 12px;
    border: 0;
    background: transparent;
    color: #aab4b8;
    font: inherit;
    font-size: 11.5px;
    cursor: pointer;
  }
  .quote {
    margin: 4px 0 28px;
    padding: 20px 24px;
    border-left: 3px solid var(--accent);
    border-radius: 0 14px 14px 0;
    background: rgba(255, 255, 255, 0.55);
    font-family: Georgia, "Times New Roman", serif;
    font-size: 22px;
    line-height: 1.45;
    color: #2c3438;
  }
  .habits {
    margin: 6px 0 22px;
    padding: 0;
    list-style: none;
    counter-reset: habit;
  }
  .habits li {
    counter-increment: habit;
    position: relative;
    padding: 11px 0 11px 46px;
    font-size: 16.5px;
    line-height: 1.55;
    border-bottom: 1px solid rgba(34, 42, 46, 0.08);
  }
  .habits li::before {
    content: counter(habit, decimal-leading-zero);
    position: absolute;
    left: 0;
    top: 12px;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: var(--teal);
  }
  .closing { margin-top: 24px; }
  footer {
    width: 760px;
    margin: 0 auto;
    padding: 24px 0 56px;
    border-top: 1px solid rgba(34, 42, 46, 0.08);
    color: #8a8f92;
    font-size: 12.5px;
  }
  footer p { margin: 0; }
  .glow {
    position: fixed;
    right: -140px;
    top: 190px;
    width: 380px;
    height: 380px;
    border-radius: 50%;
    background: radial-gradient(circle at 36% 34%, rgba(255, 168, 118, 0.38), rgba(255, 168, 118, 0) 66%);
    pointer-events: none;
    filter: blur(2px);
  }
</style>
</head>
<body>
  <div class="glow" aria-hidden="true"></div>
  <header class="topbar">
    <a class="brand" href="#">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#c8522a" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/></svg>
      Northstar Journal
    </a>
    <nav class="nav">
      <a href="#">Essays</a>
      <a href="#">Field notes</a>
      <a href="#">About</a>
      <button class="subscribe" type="button">Subscribe</button>
    </nav>
  </header>
  <main class="article">
    <article>
      <p class="kicker">${escapeHtml(a.kicker)}</p>
      <h1>${escapeHtml(a.title)}</h1>
      <p class="meta">${escapeHtml(a.meta)}</p>
      <p class="lead" id="lead">${escapeHtml(a.lead)}</p>
      <div class="rule" aria-hidden="true"></div>
      <h2>${escapeHtml(a.h2a)}</h2>
      <p class="body" id="calm">When <code>streamOutput</code> is on, a translation can begin before the model has finished thinking. The text arrives in small pieces, so reading starts sooner and the wait feels shorter.</p>
      <div class="code-wrap">
        <button class="copy-btn" type="button">Copy</button>
        <pre><code>const result = await translator.translate(text, {
  stream: true,
  target: "zh-CN"
});</code></pre>
      </div>
      <blockquote class="quote">${escapeHtml(a.quote)}</blockquote>
      <p class="body" id="reach">${escapeHtml(a.p2)}</p>
      <h2>${escapeHtml(a.h2b)}</h2>
      <ul class="habits">
        <li>${escapeHtml(a.li1)}</li>
        <li>${escapeHtml(a.li2)}</li>
        <li>${escapeHtml(a.li3)}</li>
      </ul>
      <p class="body closing" id="closing">${escapeHtml(a.closing)}</p>
    </article>
  </main>
  <footer>
    <p>${escapeHtml(a.footer)}</p>
  </footer>
</body>
</html>`;
}

export function scanHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Scanned memo — Northstar Journal</title>
<style>
  * { box-sizing: border-box; }
  html { scrollbar-width: none; }
  html::-webkit-scrollbar { width: 0; height: 0; }
  body {
    margin: 0;
    min-height: 100vh;
    font-family: "Segoe UI", system-ui, sans-serif;
    color: #222a2e;
    background:
      radial-gradient(900px 560px at 18% 8%, #f2e6d7 0%, rgba(242, 230, 215, 0) 58%),
      linear-gradient(135deg, #e9ddd0, #f6efe5 54%, #e5d7c8);
  }
  .preview {
    width: 900px;
    margin: 0 auto;
    padding: 38px 0 60px;
  }
  .preview-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin: 0 8px 20px;
    color: #5e666a;
    font-size: 13.5px;
  }
  .preview-head strong {
    color: #2d3539;
    font-size: 19px;
    font-weight: 650;
    letter-spacing: -0.01em;
  }
  .paper {
    position: relative;
    width: 780px;
    margin: 0 auto;
    padding: 48px 58px 52px;
    border-radius: 4px;
    color: #2b3235;
    background:
      linear-gradient(90deg, rgba(0, 0, 0, 0.015) 1px, transparent 1px) 0 0 / 28px 28px,
      linear-gradient(#fffdf9, #fbf7ef);
    box-shadow:
      0 2px 2px rgba(60, 46, 32, 0.08),
      0 26px 50px -28px rgba(60, 46, 32, 0.55),
      0 0 0 1px rgba(120, 100, 78, 0.12);
    transform: rotate(-0.5deg);
    font-family: "Courier New", Consolas, monospace;
    user-select: none;
  }
  .paper::after {
    content: "";
    position: absolute;
    inset: 0;
    pointer-events: none;
    background:
      repeating-linear-gradient(0deg, rgba(90, 80, 66, 0.025) 0 1px, transparent 1px 3px),
      radial-gradient(120% 90% at 50% 0%, transparent 62%, rgba(128, 106, 80, 0.1));
    mix-blend-mode: multiply;
  }
  .memo-title {
    font-size: 27px;
    font-weight: 700;
    letter-spacing: 0.22em;
    margin-bottom: 8px;
  }
  .memo-sub {
    font-size: 12px;
    letter-spacing: 0.14em;
    color: #8a7f70;
    margin-bottom: 26px;
  }
  .memo-meta {
    display: grid;
    grid-template-columns: 92px 1fr;
    row-gap: 7px;
    font-size: 14.5px;
    line-height: 1.45;
    margin-bottom: 24px;
  }
  .memo-meta dt { color: #8a7f70; }
  .memo-meta dd { margin: 0; font-weight: 700; }
  .memo-rule {
    height: 2px;
    margin: 0 0 24px;
    background: linear-gradient(90deg, #3a4448, rgba(58, 68, 72, 0.1));
  }
  .memo-body {
    margin: 0;
    font-size: 17px;
    line-height: 1.85;
    color: #30383c;
  }
  .stamp {
    position: absolute;
    right: 44px;
    bottom: 34px;
    padding: 7px 16px 5px;
    border: 3px solid rgba(190, 58, 48, 0.58);
    border-radius: 5px;
    color: rgba(190, 58, 48, 0.68);
    font-size: 22px;
    font-weight: 700;
    letter-spacing: 0.16em;
    transform: rotate(-9deg);
  }
  .scan-grid {
    display: flex;
    gap: 30px;
    justify-content: center;
    margin-top: 26px;
  }
  .scan-chip {
    width: 286px;
    padding: 15px 18px;
    border-radius: 16px;
    background: rgba(255, 253, 249, 0.66);
    border: 1px solid rgba(120, 100, 78, 0.14);
    box-shadow: 0 16px 34px -28px rgba(60, 46, 32, 0.5);
    font-family: "Segoe UI", system-ui, sans-serif;
    color: #5c6468;
    font-size: 12.5px;
    line-height: 1.55;
  }
  .scan-chip strong { display: block; color: #2f373b; font-size: 13.5px; margin-bottom: 3px; }
</style>
</head>
<body>
  <main class="preview">
    <div class="preview-head"><strong>Scanned memo</strong><span>Originals · page 1</span></div>
    <section class="paper" id="scan-paper">
      <div class="memo-title">MEMORANDUM</div>
      <div class="memo-sub">NORTHSTAR RESEARCH · INTERNAL NOTE</div>
      <dl class="memo-meta">
        <dt>To</dt><dd>Product Team</dd>
        <dt>From</dt><dd>Research Desk</dd>
        <dt>Date</dt><dd>12 March 2026</dd>
        <dt>Subject</dt><dd>Reading tools that stay out of the way</dd>
      </dl>
      <div class="memo-rule"></div>
      <p class="memo-body" id="scan-body">${DEMO.scan.source.join('<br>')}</p>
      <div class="stamp">SCANNED</div>
    </section>
    <div class="scan-grid">
      <div class="scan-chip"><strong>Scanned at 300 dpi</strong>Original paper colour and texture are kept for a realistic OCR sample.</div>
      <div class="scan-chip"><strong>No selectable text layer</strong>This sample represents a page that only exists as pixels, so translation runs through image OCR.</div>
    </div>
  </main>
</body>
</html>`;
}

/** 把字符串拆成适合 SSE 展示的小片（按码点，避免切坏代理对） */
function splitChunks(text, size = 2) {
  const chars = Array.from(text);
  const pieces = [];
  for (let i = 0; i < chars.length; i += size) pieces.push(chars.slice(i, i + size).join(''));
  return pieces;
}

function pdfEscape(text) {
  return String(text).replace(/([\\()])/g, '\\$1');
}

/**
 * 生成单页双栏规格书 PDF（ASCII 文本层 + 可选斜角浅灰水印）。
 * 水印同页重复 2 处，满足 WatermarkKit 的「同页重复 ≥2」学习条件。
 * 页面只留左对齐页眉/页脚：右对齐的页眉页脚会被段落模型的栏宽判定误当成
 * 正文栏的最右边界，导致右栏首行被判成「未满行」而拆段。
 */
export function makeSpecPdf({ watermark = false, titleImage = null } = {}) {
  const W = 842;
  const H = 595;
  const margin = 48;
  const colGap = 28;
  const colWidth = (W - margin * 2 - colGap) / 2;
  const colX = [margin, margin + colWidth + colGap];
  const bodyFont = 10.8;
  const leading = 14.4;

  const objects = [];
  const add = (body) => {
    objects.push(body);
    return objects.length;
  };
  // 先占位 catalog/pages，回填编号
  const catalogIdx = add('');
  const pagesIdx = add('');
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  // 主标题用 1400×240 的 JPEG 位图（assets 由 make-fixtures.py 生成），不进入文本层：
  // 否则「翻译本页」会给巨大标题盖一个译文浮层，画面看起来很乱。
  let titleImgIdx = null;
  if (titleImage) {
    titleImgIdx = add(
      `<< /Type /XObject /Subtype /Image /Width 1400 /Height 240 /ColorSpace /DeviceRGB ` +
        `/BitsPerComponent 8 /Filter /DCTDecode /Length ${titleImage.length} >>\nstream\n` +
        `${titleImage.toString('latin1')}\nendstream`
    );
  }

  function contentForPage() {
    const ops = [];
    const T = (x, y, size, text, font = 'F1', gray = 0) => {
      ops.push(`BT /${font} ${size} Tf ${gray} g 1 0 0 1 ${x} ${y} Tm (${pdfEscape(text)}) Tj ET`);
    };
    // 顶部深色条 + 标题区（只放左对齐页眉；右对齐文字会污染栏宽判定）
    ops.push('0.09 0.21 0.22 rg 0 561 842 34 re f');
    T(48, 573, 8.5, 'NORTHWIND ENERGY · FIELD SPECIFICATION', 'F2', 0.92);
    let bodyStartY = 450;
    if (titleImage) {
      ops.push('q 760 0 0 130.29 48 400 cm /Im1 Do Q');
      ops.push('0.72 0.77 0.75 RG 0.8 w 48 382 m 794 382 l S');
      ops.push('0.07 0.42 0.4 rg 48 374 72 2.2 re f');
      bodyStartY = 344;
    } else {
      T(48, 512, 23, DEMO.pdf.title, 'F2', 0.12);
      T(48, 492, 10.5, DEMO.pdf.subtitle, 'F1', 0.34);
      ops.push('0.72 0.77 0.75 RG 0.8 w 48 477 m 794 477 l S');
      ops.push('0.07 0.42 0.4 rg 48 470 72 2.2 re f');
    }

    // 水印（先画，正文覆盖其上；浅灰 + 42pt + 斜角）。位置保持在白色正文区，
    // 不压到顶部色带：水印的文本层 span 区域才会精确覆盖烘焙到页面的浅灰字形。
    const watermarks = [[110, 150, 28], [430, 70, 28]];
    if (watermark) {
      for (const [x, y, deg] of watermarks) {
        const rad = (deg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        ops.push(`q BT /F2 42 Tf 0.84 0.84 0.84 rg ${c.toFixed(4)} ${s.toFixed(4)} ${(-s).toFixed(4)} ${c.toFixed(4)} ${x} ${y} Tm (CONFIDENTIAL) Tj ET Q`);
      }
    }

    // 双栏正文：每栏两段，段间留出足够空白让译文浮层贴在段落下方（不盖原文）。
    const layout = [
      { col: 0, para: DEMO.pdf.paragraphs[0] },
      { col: 1, para: DEMO.pdf.paragraphs[1] },
      { col: 0, para: DEMO.pdf.paragraphs[2] },
      { col: 1, para: DEMO.pdf.paragraphs[3] },
    ];
    const nextY = [bodyStartY, bodyStartY];
    const paragraphGap = 68;
    for (const item of layout) {
      let y = nextY[item.col];
      for (const line of item.para.lines) {
        T(colX[item.col], y, bodyFont, line, 'F1', 0.12);
        y -= leading;
      }
      y -= paragraphGap;
      nextY[item.col] = y;
    }

    // 页脚
    ops.push(`0.72 0.77 0.75 RG 0.8 w ${margin} 44 m ${W - margin} 44 l S`);
    T(margin, 27, 8, 'NORTHWIND ENERGY · Quiet Power Controller · Field Specification', 'F1', 0.42);
    return ops.join('\n');
  }

  const pageObjs = [];
  for (let pageNo = 1; pageNo <= 1; pageNo++) {
    const stream = contentForPage();
    const contentIdx = add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    const pageIdx = add(
      `<< /Type /Page /Parent ${pagesIdx} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >>` +
        `${titleImgIdx ? ` /XObject << /Im1 ${titleImgIdx} 0 R >>` : ''} >> /Contents ${contentIdx} 0 R >>`
    );
    pageObjs.push(pageIdx);
  }
  objects[catalogIdx - 1] = `<< /Type /Catalog /Pages ${pagesIdx} 0 R >>`;
  objects[pagesIdx - 1] = `<< /Type /Pages /Kids [${pageObjs.map((i) => `${i} 0 R`).join(' ')}] /Count ${pageObjs.length} >>`;

  let out = '%PDF-1.7\n%\xE2\xE3\xCF\xD3\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogIdx} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
  });
  res.end(body);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sseWrite(res, payload) {
  if (res.destroyed || res.writableEnded) return false;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
  return true;
}

async function streamDemoText(res, translation, { think = false } = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  const alive = () => !res.destroyed && !res.writableEnded;
  if (think) {
    // 推理阶段：约 2.1s，让「思考中 · Ns」按秒出现两档；推理原文绝不进入结果区
    for (let i = 0; i < 3; i++) {
      await wait(i === 0 ? 320 : 720);
      if (!alive()) return;
      if (!sseWrite(res, { choices: [{ delta: { reasoning_content: '正在梳理语义与语气。' } }] })) return;
    }
    await wait(420);
  } else {
    await wait(140);
  }
  if (!alive()) return;
  const chunks = splitChunks(translation, 2);
  for (const chunk of chunks) {
    await wait(74);
    if (!alive()) return;
    if (!sseWrite(res, { choices: [{ delta: { content: chunk } }] })) return;
  }
  await wait(260);
  if (!alive()) return;
  res.write('data: [DONE]\n\n');
  res.end();
}

export function startDemoServer({ port = 8977 } = {}) {
  // streamRules：当前录制场景允许回 SSE 的规则 id（由录制器逐场景设置）。
  // 同一段文本在划词弹窗场景要展示流式/思考计时，在整页场景则需要快速整段返回。
  const state = { requests: [], unmatched: [], streamRules: [] };
  let titleImage = null;
  try {
    titleImage = fs.readFileSync(TITLE_IMAGE_PATH);
  } catch {
    // 没有标题位图时退化为文本标题（旧版式仍可用）
  }
  const specPdfBytes = makeSpecPdf({ watermark: false, titleImage });
  const watermarkPdfBytes = makeSpecPdf({ watermark: true, titleImage });
  const pdfFiles = {
    '/spec.pdf': specPdfBytes,
    '/watermark.pdf': watermarkPdfBytes,
  };
  const article = articleHtml();
  const scan = scanHtml();

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (url.pathname === '/' || url.pathname === '/article') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(article);
      return;
    }
    if (url.pathname === '/scan') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(scan);
      return;
    }
    if (pdfFiles[url.pathname]) {
      const pdfBytes = pdfFiles[url.pathname];
      const rangeHeader = req.headers.range;
      if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
        const [startRaw, endRaw] = rangeHeader.replace('bytes=', '').split('-');
        const start = startRaw === '' ? Math.max(0, pdfBytes.length - Number(endRaw)) : Number(startRaw);
        const end = endRaw === '' || startRaw === '' ? pdfBytes.length - 1 : Math.min(pdfBytes.length - 1, Number(endRaw));
        if (start > end || start >= pdfBytes.length) {
          res.writeHead(416, { 'Content-Range': `bytes */${pdfBytes.length}` });
          res.end();
          return;
        }
        const chunk = pdfBytes.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'application/pdf',
          'Content-Length': chunk.length,
          'Content-Range': `bytes ${start}-${end}/${pdfBytes.length}`,
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(chunk);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': pdfBytes.length,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(pdfBytes);
      return;
    }
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname.startsWith('/v1/')) {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          /* 保持空对象 */
        }
        const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        const userMessage = messages.find((m) => m && m.role === 'user');
        const content = userMessage ? userMessage.content : '';
        const isImage = Array.isArray(content) || /image_url/.test(body);
        if (isImage) {
          const imageRec = { kind: 'image', at: Date.now() };
          state.requests.push(imageRec);
          setTimeout(() => {
            if (res.destroyed || res.writableEnded) return;
            imageRec.finishedAt = Date.now();
            sendJson(res, 200, {
              choices: [{ message: { role: 'assistant', content: DEMO.scan.translation } }],
            });
          }, 1250);
          return;
        }
        const text = typeof content === 'string' ? content : '';
        const matched = translateDemoText(text);
        const requestRecord = {
          kind: 'text',
          stream: parsed.stream === true,
          at: Date.now(),
          rule: matched ? matched.id : null,
          think: !!(matched && matched.think),
          sse: false,
        };
        state.requests.push(requestRecord);
        const translation = matched
          ? matched.text
          : `（未匹配演示文本）${text}`;
        if (!matched) {
          state.unmatched.push(text.slice(0, 160));
          try {
            // 仅写仓库内的临时调试文件，便于补齐夹具；不进控制台
            fs.mkdirSync(CAPTURE_DIR, { recursive: true });
            fs.appendFileSync(path.join(CAPTURE_DIR, 'unmatched.txt'), `${text.slice(0, 300)}\n---\n`);
          } catch {
            /* 调试记录失败不影响 mock 响应 */
          }
        }
        // 只有需要展示流式效果的两条演示文本才回 SSE；其余（整页/PDF 批量等）按
        // 「网关无视 stream 返回普通 JSON」路径快速整段返回——扩展有对应的降级/归一逻辑。
        if (
          parsed.stream === true &&
          matched &&
          matched.stream === true &&
          Array.isArray(state.streamRules) &&
          state.streamRules.includes(matched.id)
        ) {
          requestRecord.sse = true;
          streamDemoText(res, translation, { think: !!(matched && matched.think) })
            .then(() => {
              requestRecord.finishedAt = Date.now();
            })
            .catch(() => {
              /* 客户端提前断开：忽略 */
            });
          return;
        }
        const delay = matched && matched.id.startsWith('pdf-') ? 300 : 240;
        setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          requestRecord.finishedAt = Date.now();
          sendJson(res, 200, {
            choices: [{ message: { role: 'assistant', content: translation } }],
          });
        }, delay);
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        server,
        state,
        port,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
