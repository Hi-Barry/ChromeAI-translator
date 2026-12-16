/**
 * 非流式入口的「进行中骨架」（ticket #76）
 *
 * 区块翻译与 PDF 单段翻译都不做流式：译文仍然一次性插入，但点击后必须有
 * 一个进行中的视觉提示（骨架），且骨架不能改变宿主页面/PDF 文本层的版式。
 *  - `data-ai-translated="pending"` 早就在 page-translate.js 里设置，但 CSS 从无对应规则
 *  - 系统「减少动态效果」下骨架必须静止（静态描边/底色），不能继续扫动
 *
 * 侧边栏/区块 UI 无既有单测设施，这里按仓库既有做法用源码级守卫固定契约。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

/** 取 selector 为起点的一条规则体（到下一个 } 为止） */
function ruleBody(css, selector, from = 0) {
  const start = css.indexOf(selector, from);
  assert.ok(start >= 0, `CSS 缺少规则 ${selector}`);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  return { start, body: css.slice(open + 1, close) };
}

/** 定位第 n 个 @media (prefers-reduced-motion: reduce) 块（含嵌套花括号） */
function reducedMotionBlocks(css) {
  const marker = '@media (prefers-reduced-motion: reduce)';
  const blocks = [];
  let from = 0;
  for (;;) {
    const start = css.indexOf(marker, from);
    if (start < 0) break;
    const open = css.indexOf('{', start);
    let depth = 1;
    let i = open + 1;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    blocks.push(css.slice(start, i));
    from = i;
  }
  return blocks;
}

// ==================== 区块翻译骨架 ====================

test('区块翻译：data-ai-translated="pending" 有骨架样式（扫光动画）', () => {
  const css = read('page-translate.css');
  const { body } = ruleBody(css, '[data-ai-translated="pending"]');
  assert.match(body, /background-image:\s*linear-gradient|background:\s*linear-gradient/,
    '骨架必须有可见的渐变扫光，而不是空规则');
  assert.match(body, /animation:\s*ai-translate-pending-sweep/, '骨架必须有扫光动画');
  assert.match(css, /@keyframes\s+ai-translate-pending-sweep/, '扫光动画必须有 keyframes 定义');
});

test('区块翻译：骨架只动背景，不动布局与正文可读性', () => {
  const css = read('page-translate.css');
  const { body } = ruleBody(css, '[data-ai-translated="pending"]');
  assert.doesNotMatch(body, /display:\s*none/, '骨架不得隐藏正在翻译的原文');
  assert.doesNotMatch(body, /(?:^|;)\s*(?:height|width|padding|margin)\s*:/,
    '骨架不得改变块尺寸/间距（批量翻译不得抖动版式）');
  assert.doesNotMatch(body, /position:\s*absolute/, '不得为骨架把原文块改成绝对定位（会脱离文档流）');
});

// ==================== 减少动态效果：骨架静止 ====================

test('减少动态效果：区块与 PDF 骨架都静止（不再扫动）', () => {
  const css = read('page-translate.css');
  const blocks = reducedMotionBlocks(css);
  assert.ok(blocks.length > 0, 'CSS 必须有 prefers-reduced-motion 规则');
  const staticRules = blocks.filter((b) =>
    b.includes('[data-ai-translated="pending"]') && /animation:\s*none\s*!important/.test(b));
  assert.ok(staticRules.length > 0, '减少动态效果下 pending 骨架必须 animation: none');
  const pdfStatic = blocks.filter((b) =>
    b.includes('.ai-pdf-translation-pending') && /animation:\s*none\s*!important/.test(b));
  assert.ok(pdfStatic.length > 0, '减少动态效果下 PDF 骨架必须 animation: none');
  // 静止时仍需一个可见的进行中提示（不能整条规则消失）
  assert.match(staticRules[0], /box-shadow|background/, '静止骨架也要有可见提示');
});

// ==================== PDF 单段：进行中骨架，译文到达后一次性定位 ====================

test('PDF 单段：点击后先插入进行中骨架，等待期间不做任何译文插入', () => {
  const js = read('page-translate.js');
  assert.match(js, /function createPdfPendingSkeleton/, '缺少 PDF 骨架构造');
  assert.match(js, /ai-pdf-translation-pending/, '骨架必须有独立类名');
  const start = js.indexOf('async function translatePdfParagraph');
  assert.ok(start >= 0);
  const end = js.indexOf('function translatePdfVisiblePages', start);
  const body = js.slice(start, end);
  const skeletonIdx = body.indexOf('createPdfPendingSkeleton(');
  const awaitIdx = body.indexOf('await blockCache.withCache');
  assert.ok(skeletonIdx >= 0 && skeletonIdx < awaitIdx, '骨架必须在等待网络之前插入');
  assert.ok(body.includes('finally'), '骨架必须在成功/失败/过期路径都能移除（finally）');
  const insertIdx = body.indexOf('insertPdfTranslationBox(');
  const finallyIdx = body.indexOf('finally');
  assert.ok(insertIdx > finallyIdx, '真实浮层必须在骨架移除后一次性插入（不边流边重排）');
});

test('PDF 批量（翻译本页）不显示单段骨架：与改动前一致', () => {
  const js = read('page-translate.js');
  const start = js.indexOf('function translatePdfVisiblePages');
  const end = js.indexOf('function revertPdfTranslations', start);
  const bulk = js.slice(start, end);
  assert.doesNotMatch(bulk, /createPdfPendingSkeleton/, '批量翻译不得逐段插骨架');
  // picker 单段入口才传 pending
  assert.match(js, /translatePdfParagraph\(job\.pageEl, job\.para,\s*(?:null|undefined),\s*\{\s*pending:\s*true\s*\}\)/,
    'picker 单段点击必须显式传 { pending: true }');
});

test('PDF 骨架样式：绝对定位、不拦截点击、不带译文类名（不参与碰撞/占用区间）', () => {
  const css = read('page-translate.css');
  // 骨架扫光与 .ai-pdf-translation-pending 选择器共用一个规则，这里取带定位声明的那条
  const rules = [...css.matchAll(/\.ai-pdf-translation-pending[^{]*\{[^}]*\}/g)].map((m) => m[0]);
  const body = rules.find((r) => /position:\s*absolute/.test(r));
  assert.ok(body, '缺少 .ai-pdf-translation-pending 的定位规则');
  assert.match(body, /position:\s*absolute\s*!important/, '骨架必须按段落坐标绝对定位（不改文本层布局）');
  assert.match(body, /pointer-events:\s*none\s*!important/, '骨架不得拦截点击');
  assert.doesNotMatch(body, /z-index:\s*2147483647/, '骨架不需要盖过整页 UI');
  const js = read('page-translate.js');
  assert.match(js, /className\s*=\s*'ai-pdf-translation-pending'/,
    '骨架类名必须与 .ai-pdf-translation 区分（usedBands/碰撞裁剪只认 .ai-pdf-translation）');
});
