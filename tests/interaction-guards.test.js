/**
 * 交互回归守卫（issue #24）
 *
 * 曾经：FAB 菜单鼠标路过就弹出并盖住页面、× 只有 18px 且被屏幕边缘裁切、
 * 关闭 FAB 后菜单残留、picker 模式下菜单点不动、弹窗正文颜色等于边框颜色、
 * 拖动每事件强制布局且鼠标在窗口外松开后会一直跟随光标。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

function read(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

test('弹窗正文颜色不再由边框颜色决定', () => {
  const src = read('content.js');
  assert.ok(!/style\.color\s*=\s*userConfig\.popupBorderColor/.test(src), '不得用边框色作为正文色');
  // 软糖主题起正文色统一由 translator-popup.css 管理（含深色主题），content.js 不再写 inline color
  assert.ok(!/setProperty\('color'/.test(src), '正文色不得通过 inline style 设置');
  const css = read('translator-popup.css');
  assert.match(css, /\.ai-translator-popup \.translated-text\s*\{[^}]*color:\s*#2B2D42/, '正文必须使用固定高对比色');
});

test('FAB 菜单由点击打开，且 Esc 可关闭', () => {
  const src = read('page-translate.js');
  assert.match(src, /fab\.addEventListener\('click'/, 'FAB 必须支持点击打开菜单');
  assert.match(src, /key === 'Escape'/, '菜单必须支持 Esc 关闭');
  assert.match(src, /function hideFabMenu/, '菜单必须只有一处关闭实现');
});

test('关闭 FAB 时连带清理菜单与监听器', () => {
  const src = read('page-translate.js');
  const anchor = src.indexOf('closeBtn.addEventListener');
  assert.ok(anchor > 0, '缺少关闭按钮绑定');
  const block = src.slice(anchor, anchor + 500);
  assert.match(block, /hideFabMenu\(\)/, '关闭 FAB 必须同时关闭菜单');
  assert.match(block, /_cleanupListeners/, '关闭 FAB 必须解绑全局监听');
});

test('picker 模式的点击守卫覆盖 FAB 菜单与 toast', () => {
  const src = read('page-translate.js');
  assert.match(src, /closest\('\.ai-translate-fab, \.ai-fab-menu, #ai-translate-toast'\)/, '守卫必须包含菜单与 toast');
});

test('拖动使用 rAF 合帧并有取消兜底', () => {
  const src = read('content.js');
  assert.match(src, /requestAnimationFrame/, '拖动必须合帧');
  assert.match(src, /pointercancel|'blur'/, '必须有取消兜底');
  assert.match(src, /addEventListener\('resize'/, '窗口尺寸变化必须重新夹取');
});

test('FAB 关闭按钮至少 24px', () => {
  const css = read('page-translate.css');
  const start = css.indexOf('.ai-translate-fab-close {');
  const body = css.slice(start, css.indexOf('}', start));
  const w = body.match(/width:\s*(\d+)px/);
  const h = body.match(/height:\s*(\d+)px/);
  assert.ok(w && Number(w[1]) >= 24, `关闭按钮宽度 ${w && w[1]}px 小于 24px`);
  assert.ok(h && Number(h[1]) >= 24, `关闭按钮高度 ${h && h[1]}px 小于 24px`);
});

// ==================== 整页翻译：控件附属文本不得被翻译 ====================
// 实测案例：文档站代码块右上角的「Copy code to clipboard」按钮被整页翻译后，
// 在代码块上插出一个带边框背景的块级译文，直接把版式炸掉（截图见 issue 报告）。
// 根因：INTERACTIVE_SELECTOR 只排除了 button/a 等祖先，而 sr-only 标签、
// role=tooltip 浮层、hover 提示往往是普通 div，isVisible() 也拦不住（只是被 clip/1px/透明藏起来）。

test('整页翻译：排除 role=tooltip / aria-hidden / sr-only / tooltip 类名', () => {
  const src = read('page-translate.js');
  assert.match(src, /NON_CONTENT_ANCESTOR_SELECTOR/, '必须有按祖先匹配的语义选择器');
  ['[role="tooltip"]', '[aria-hidden="true"]', '[hidden]'].forEach((sel) => {
    assert.ok(src.includes(sel), `NON_CONTENT_ANCESTOR_SELECTOR 缺 ${sel}`);
  });
  assert.match(src, /NON_CONTENT_SELF_SELECTOR/, '必须有只认元素自身的类名选择器');
  ['[class*="sr-only"]', '[class*="visually-hidden"]', '[class*="screen-reader"]',
    '[class*="tooltip"]', '[class*="clipboard"]'].forEach((sel) => {
    assert.ok(src.includes(sel), `NON_CONTENT_SELF_SELECTOR 缺 ${sel}`);
  });
});

test('整页翻译：类名子串选择器不得按祖先匹配（GitHub README 整块被跳过的事故）', () => {
  const src = read('page-translate.js');
  // 事故：GitHub 把整个 README 包在 <div class="js-snippet-clipboard-copy-unpositioned"> 里，
  // closest('[class*="clipboard"]') 会把整块正文判成控件附属文本 → picker 不出框、整页翻译漏掉
  assert.match(src, /el\.matches\(NON_CONTENT_SELF_SELECTOR\)/, '类名类必须用 matches（只看自己）');
  assert.doesNotMatch(src, /closest\(NON_CONTENT_SELF_SELECTOR\)/, '类名类不得用 closest（会误伤祖先容器）');
  // 语义类则可以按祖先匹配
  assert.match(src, /el\.closest\(NON_CONTENT_ANCESTOR_SELECTOR\)/, '语义类用 closest');
});

test('整页翻译：屏幕阅读器文本（clip/inset/1px/透明）判定为不可翻译', () => {
  const src = read('page-translate.js');
  assert.match(src, /function isNonContentText/, '必须有 isNonContentText 判定');
  assert.match(src, /style\.clip/, 'sr-only 的 clip: rect(0,0,0,0) 必须识别');
  assert.match(src, /style\.clipPath/, 'sr-only 的 clip-path: inset(50%) 必须识别');
  assert.match(src, /parseFloat\(style\.fontSize\) < 1/, 'font-size: 0 必须识别');
  assert.match(src, /rect\.width < 4 && rect\.height < 4/, '1px×1px 的屏读文本必须识别');
});

test('整页翻译：绝对定位的小尺寸短文本按 tooltip 处理（不带 role/类名也算）', () => {
  const src = read('page-translate.js');
  assert.match(src, /pos === 'absolute' \|\| pos === 'fixed'/, '必须识别绝对/固定定位浮层');
  assert.match(src, /rect\.width <= 320 && rect\.height <= 60/, '浮层尺寸阈值必须存在');
  assert.match(src, /length <= 80/, '浮层文本长度阈值必须存在（避免误伤长正文）');
});

test('整页翻译：collectLeafTextBlocks 收集路径逐项过滤控件附属文本', () => {
  // 回归变异：删掉 collectLeafTextBlocks 里的任意一条过滤调用必须变红
  // （旧守卫只数 isNonContentText( 出现次数 >= 3，删掉这一路仍会绿）
  const src = read('page-translate.js');
  const start = src.indexOf('function collectLeafTextBlocks');
  const end = src.indexOf('async function translateBlocks');
  assert.ok(start > 0 && end > start, '缺少 collectLeafTextBlocks');
  const collect = src.slice(start, end);

  assert.match(collect, /if\s*\(\s*isNonContentText\(el\)\s*\)\s*continue;/,
    '收集路径必须跳过 role=tooltip/sr-only/aria-hidden 等控件附属文本');
  assert.match(collect, /if\s*\(\s*isInsideInteractiveControl\(el\)\s*\)\s*continue;/,
    '收集路径必须跳过交互控件内部的文本');
  assert.match(collect, /buildTranslatableText\(el\)\.text\.length\s*<\s*MIN_TEXT_LENGTH/,
    '收集路径必须按子树过滤后的正文长度判空');

  // 交互元素排除面也要覆盖常见控件角色
  ['[role="switch"]', '[role="checkbox"]', '[role="menu"]', '[role="toolbar"]', '[contenteditable="true"]']
    .forEach((sel) => assert.ok(src.includes(sel), `INTERACTIVE_SELECTOR 缺 ${sel}`));
});

test('整页翻译：findPickable picker 路径逐项过滤控件附属文本', () => {
  // 回归变异：删掉 findPickable 里命中点或向上候选的任一条过滤必须变红
  const src = read('page-translate.js');
  const start = src.indexOf('function findPickable');
  const end = src.indexOf('function positionOverlay');
  assert.ok(start > 0 && end > start, '缺少 findPickable');
  const picker = src.slice(start, end);

  assert.match(picker, /if\s*\(\s*isNonContentText\(el\)\s*\)\s*return null;/,
    'picker 命中点必须排除控件附属文本');
  assert.match(picker, /if\s*\(\s*isInsideInteractiveControl\(el\)\s*\)\s*return null;/,
    'picker 命中点必须排除交互控件内部');
  assert.match(picker, /!isNonContentText\(node\)/,
    'picker 向上找候选块时每一层都必须排除控件附属文本');
  assert.match(picker, /buildTranslatableText\(node\)\.text\.length\s*>=\s*MIN_TEXT_LENGTH/,
    'picker 候选块必须按子树过滤后的正文长度判空');
});

test('picker：渲染文档正文（.markdown-body）里的链接算正文，不是交互元素', () => {
  const src = read('page-translate.js');
  // 事故：整行都是链接的段落（如 README 顶部的 openworker.com · Desktop App · …）
  // 因为 a[href] 被整体排除，hover 一个框都出不来
  assert.match(src, /function isInsideRenderedDoc/, '必须有渲染文档正文判定');
  assert.match(src, /markdown-body/, '判定要认 .markdown-body 容器');
  assert.match(src, /interactive\.tagName === 'A' && isInsideRenderedDoc\(interactive\)/,
    '正文容器内的 A 必须放行，其它交互元素仍排除');
});

// ==================== 控件附属文本按子树过滤（issue #82 / ticket #83） ====================
// 实测案例：GitHub 代码块复制控件外层是一个没有属性/类名的普通 <div>，
// 里面只有 <button aria-labelledby="…"> 和 data-component="Tooltip" 的兄弟 <span>。
// 旧实现只检查候选块自身/祖先，不检查后代；buildTranslatableText 又盲目递归所有文本节点，
// 于是包装 <div> 被当成叶子文本块，把隐藏 tooltip 文案「Copy code to clipboard」翻了出去。
// 修复规则：按文本节点/子树粒度排除交互控件与控件附属文本；过滤后无正文则不成为候选块。

test('控件附属文本：子树过滤必须识别 data-component=Tooltip 与 aria-labelledby/describedby 引用', () => {
  const src = read('page-translate.js');
  assert.ok(src.includes('[data-component="Tooltip"]'), '必须识别 data-component="Tooltip"');
  assert.match(src, /function isNonContentSubtree/, '必须有按子树判断控件附属文本的入口');
  assert.match(src, /function isReferencedByInteractiveControl/, '必须有交互控件引用元素判定');
  assert.match(src, /aria-labelledby/, '必须识别 aria-labelledby 引用');
  assert.match(src, /aria-describedby/, '必须识别 aria-describedby 引用');
  assert.match(src, /INTERACTIVE_SELECTOR/, '引用方只认交互控件（INTERACTIVE_SELECTOR）');
});

test('控件附属文本：文本提取遍历子节点时必须按子树排除，不能只看元素自身', () => {
  const src = read('page-translate.js');
  const buildStart = src.indexOf('function buildTranslatableText');
  const buildEnd = src.indexOf('async function translateSingleBlock');
  assert.ok(buildStart > 0 && buildEnd > buildStart, '缺少 buildTranslatableText');
  const build = src.slice(buildStart, buildEnd);
  assert.match(build, /isNonContentSubtree\(node\)/, '文本提取每进入一个节点都必须走子树过滤');
  assert.match(build, /walk\(node\.childNodes\[i\]\)/, '过滤必须在递归子节点之前');
  const subtreeStart = src.indexOf('function isNonContentSubtree');
  const subtreeEnd = src.indexOf('function buildTranslatableText');
  assert.ok(subtreeStart > 0 && subtreeEnd > subtreeStart, 'isNonContentSubtree 必须定义在文本提取之前');
  const subtree = src.slice(subtreeStart, subtreeEnd);
  assert.match(subtree, /isInsideInteractiveControl\(|closest\(INTERACTIVE_SELECTOR\)/,
    '子树过滤必须排除交互控件内部文本');
  assert.match(subtree, /isNonContentText\(/, '子树过滤必须复用既有非正文判定');
  // 类名子串选择器仍只能匹配元素自身，不得改为祖先匹配（GitHub README 回归）
  assert.doesNotMatch(subtree, /closest\(NON_CONTENT_SELF_SELECTOR\)/,
    '类名子串选择器不得按祖先匹配');
});

// ==================== 选区候选定位（issue #95） ====================

test('#95 选区候选：正文根容器不依赖 main 或 GitHub 类名', () => {
  const src = read('page-translate.js');
  const match = src.match(/var CONTENT_ROOT_SELECTOR = '([^']*)';/);
  assert.ok(match, '缺少 CONTENT_ROOT_SELECTOR');
  const sel = match[1];
  assert.doesNotMatch(sel, /\bmain\b/, 'main 在 GitHub 包住页签栏/侧栏/文件列表，不得作为正文根容器');
  assert.doesNotMatch(sel, /role="main"/, '[role="main"] 同理不得作为正文根容器');
  assert.doesNotMatch(sel, /markdown-body/, '正文根容器不得依赖 GitHub 类名');
  assert.match(sel, /article/, '必须识别语义正文容器 article');
});

test('#95 选区候选：非正文豁免只放行内含正文根容器的 clipboard 包装', () => {
  const src = read('page-translate.js');
  const start = src.indexOf('function isNonContentText');
  const end = src.indexOf('function isReferencedByInteractiveControl');
  assert.ok(start > 0 && end > start, '缺少 isNonContentText');
  const body = src.slice(start, end);
  assert.match(body, /el\.matches\(NON_CONTENT_SELF_SELECTOR\)/, '类名类仍只看元素自身');
  assert.match(body, /\[class\*="clipboard"\]/, '只对 clipboard 包装放行');
  assert.match(body, /querySelector\(CONTENT_ROOT_SELECTOR\)/, '豁免必须要求内含正文根容器');
  assert.doesNotMatch(body, /CONTENT_BLOCK_SELECTOR/,
    '不得仅凭任意正文块就豁免 tooltip / sr-only 容器');
});

test('#95 选区候选：空白吸附池排除译文自身与交互控件内部', () => {
  const src = read('page-translate.js');
  const start = src.indexOf('function isPickerCandidate');
  const end = src.indexOf('function pickerDistanceToRect');
  assert.ok(start > 0 && end > start, '缺少 isPickerCandidate');
  const body = src.slice(start, end);
  assert.match(body, /closest\('\.ai-translation'\)/, '译文块不得进入吸附池');
  assert.match(body, /isInsideInteractiveControl\(/, '交互控件内部不得进入吸附池');
});

test('#95 选区单块：点击行内代码单元格允许翻译，整页仍跳过代码块', () => {
  const src = read('page-translate.js');
  const singleStart = src.indexOf('async function translateSingleBlock');
  const singleEnd = src.indexOf('function insertTranslation');
  assert.ok(singleStart > 0 && singleEnd > singleStart, '缺少 translateSingleBlock');
  const single = src.slice(singleStart, singleEnd);
  assert.match(single, /isCodeBlock\(blockEl\)/, '保留代码块判定');
  assert.match(single, /allowInlineCode/, '点击单块路径必须能跳过代码块跳过规则');

  const pickedStart = src.indexOf('async function translatePickedBlock');
  const pickedEnd = src.indexOf('function onPickerClick');
  assert.ok(pickedStart > 0 && pickedEnd > pickedStart, '缺少 translatePickedBlock');
  const picked = src.slice(pickedStart, pickedEnd);
  assert.match(picked, /allowInlineCode:\s*true/, '选区点击路径必须放行行内代码块');

  const collectStart = src.indexOf('function collectLeafTextBlocks');
  const collectEnd = src.indexOf('async function translateBlocks');
  assert.ok(collectStart > 0 && collectEnd > collectStart, '缺少 collectLeafTextBlocks');
  const collect = src.slice(collectStart, collectEnd);
  assert.match(collect, /if\s*\(\s*isCodeBlock\(el\)\s*\)\s*continue;/,
    '整页翻译收集路径仍必须跳过代码块');
});

test('控件附属文本：候选收集与 picker 按过滤后的正文判空', () => {
  const src = read('page-translate.js');
  const collectStart = src.indexOf('function collectLeafTextBlocks');
  const collectEnd = src.indexOf('async function translateBlocks');
  assert.ok(collectStart > 0 && collectEnd > collectStart, '缺少 collectLeafTextBlocks');
  const collect = src.slice(collectStart, collectEnd);
  assert.match(collect, /buildTranslatableText\(el\)\.text\.length < MIN_TEXT_LENGTH/,
    '收集叶子块必须按过滤后的正文长度判空');
  const pickerStart = src.indexOf('function findPickable');
  const pickerEnd = src.indexOf('function positionOverlay');
  assert.ok(pickerStart > 0 && pickerEnd > pickerStart, '缺少 findPickable');
  const picker = src.slice(pickerStart, pickerEnd);
  assert.match(picker, /buildTranslatableText\(node\)\.text\.length >= MIN_TEXT_LENGTH/,
    'picker 向上查找必须按过滤后的正文长度判空');
});
