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

test('整页翻译：收集与 picker 两条路径都过滤控件附属文本', () => {
  const src = read('page-translate.js');
  const calls = (src.match(/isNonContentText\(/g) || []).length;
  // 1 处定义 + collectLeafTextBlocks + picker 向上查找 = 至少 3 处
  assert.ok(calls >= 3, `isNonContentText 调用点过少（${calls}），收集/picker 可能漏掉一路`);
  // 交互元素排除面也要覆盖常见控件角色
  ['[role="switch"]', '[role="checkbox"]', '[role="menu"]', '[role="toolbar"]', '[contenteditable="true"]']
    .forEach((sel) => assert.ok(src.includes(sel), `INTERACTIVE_SELECTOR 缺 ${sel}`));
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
