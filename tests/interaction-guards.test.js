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
