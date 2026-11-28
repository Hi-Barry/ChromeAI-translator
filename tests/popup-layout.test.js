/**
 * 弹窗布局回归守卫 — 布局模式只能由样式表决定
 *
 * 背景：图片翻译路径曾用内联 display:block !important 覆盖样式表的 display:flex，
 * 导致译文区失去 flex:1/min-height:0，长内容被 80vh 硬裁剪且无法滚动（issue #19）。
 * 这类回归无法用纯逻辑单测捕获，这里用源码级守卫固定约定。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const CONTENT_SCRIPTS = ['content.js', 'page-translate.js', 'image-translate.js'];

function readSource(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

test('页面注入脚本不得用内联样式覆盖弹窗/浮层的 display', () => {
  const offenders = [];
  CONTENT_SCRIPTS.forEach((file) => {
    const src = readSource(file);
    const re = /setProperty\(\s*['"]display['"]/g;
    const matches = src.match(re);
    if (matches) offenders.push(`${file}: ${matches.length}`);
  });
  assert.deepStrictEqual(offenders, [], `内联 display 覆盖会使 flex 滚动容器失效: ${offenders.join(', ')}`);
});

test('弹窗样式表仍提供 flex 列 + 译文区内部滚动', () => {
  const css = readSource('translator-popup.css');
  assert.match(css, /\.ai-translator-popup\s*\{[^}]*display:\s*flex/, '弹窗必须保持 flex 布局');
  assert.match(css, /\.translated-text\s*\{[^}]*overflow-y:\s*auto/, '译文区必须可滚动');
  assert.match(css, /\.translated-text\s*\{[^}]*min-height:\s*0/, '译文区必须有 min-height:0 才能收缩滚动');
});

test('译文气泡通铺满宽：无「译」头像、无左侧留白列', () => {
  // 用户要求去掉聊天气泡左侧的头像列（留白割裂），气泡改为全宽堆叠
  const src = readSource('content.js');
  assert.ok(!src.includes('translator-avatar'), '弹窗模板不得再渲染「译」头像');
  const css = readSource('translator-popup.css');
  assert.ok(!css.includes('translator-avatar'), '样式表不得残留头像规则（含玻璃/深色覆盖）');
  const srcRule = css.indexOf('.ai-translator-popup .translator-src {');
  assert.ok(srcRule >= 0, '缺少原文气泡规则');
  const srcBody = css.slice(srcRule, css.indexOf('}', srcRule));
  assert.ok(!/margin-left/.test(srcBody), '原文气泡不得再有左侧缩进');
});
