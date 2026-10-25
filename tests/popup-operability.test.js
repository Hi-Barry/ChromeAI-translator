/**
 * 弹窗可操作性回归守卫（issue #20）
 *
 * 弹窗曾缺少关闭按钮、对话框语义与可用的缩放手柄。这类 DOM 契约
 * 无法用纯逻辑单测捕获，这里用源码级守卫固定约定，避免重构时丢失。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

function readSource(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

/** 取出从 selector 起的第一条规则体（到下一个右花括号） */
function ruleBody(css, selector) {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `样式表缺少 ${selector}`);
  const close = css.indexOf('}', start);
  return css.slice(start, close);
}

/** 读取某类按钮在 header 块中声明的 right 偏移（px）——跳过只声明尺寸的分组选择器块 */
function headerRightOffset(css, cls) {
  const selector = '.ai-translator-popup .translator-header .' + cls;
  let from = 0;
  while (true) {
    const start = css.indexOf(selector, from);
    if (start < 0) break;
    const open = css.indexOf('{', start);
    const close = css.indexOf('}', open);
    const body = css.slice(open, close);
    const m = body.match(/right:\s*(\d+)px/);
    if (m) return Number(m[1]);
    from = start + selector.length;
  }
  assert.fail(`${cls} 缺少声明 right 偏移的 header 规则`);
  return -1;
}

test('弹窗必须提供关闭按钮与对话框语义', () => {
  const src = readSource('content.js');
  assert.match(src, /translator-close-btn/, '弹窗必须包含关闭按钮');
  assert.match(src, /setAttribute\('role',\s*'dialog'\)/, '弹窗必须声明 role=dialog');
  assert.match(src, /aria-live="polite"/, '译文区必须是 live region');
});

test('三个顶部控件都有可读名称（非 emoji）', () => {
  const src = readSource('content.js');
  ['aria-label="固定弹窗"', 'aria-label="复制翻译结果"', 'aria-label="关闭翻译窗口"'].forEach((needle) => {
    assert.ok(src.includes(needle), `缺少 ${needle}`);
  });
});

test('关闭按钮调用 closeExistingPopup（固定状态同样生效）', () => {
  const src = readSource('content.js');
  const anchor = src.indexOf("const closeBtn = popup.querySelector('#translator-close-btn')");
  assert.ok(anchor >= 0, '必须绑定关闭按钮');
  assert.ok(src.slice(anchor, anchor + 400).includes('closeExistingPopup'), '关闭按钮必须调用 closeExistingPopup');
});

test('缩放手柄命中厚度不小于 8px（可点得到）', () => {
  const css = readSource('translator-popup.css');
  ['n', 's', 'e', 'w'].forEach((edge) => {
    const body = ruleBody(css, `[data-edge="${edge}"]`);
    const m = body.match(/height:\s*(\d+)px|width:\s*(\d+)px/);
    assert.ok(m, `${edge} 边手柄缺少尺寸定义`);
    const size = Number(m[1] || m[2]);
    assert.ok(size >= 8, `${edge} 边手柄尺寸 ${size}px 小于 8px`);
  });
});

test('三个工具按钮由同一处声明位置，且右偏移互不相同（不重叠）', () => {
  const css = readSource('translator-popup.css');
  const offsets = ['translator-pin-btn', 'translator-copy-btn', 'translator-close-btn']
    .map((cls) => headerRightOffset(css, cls));
  assert.strictEqual(new Set(offsets).size, 3, `三个按钮的 right 偏移必须互不相同: ${offsets.join(', ')}`);

  ['translator-pin-btn', 'translator-copy-btn', 'translator-close-btn'].forEach((cls) => {
    const base = ruleBody(css, `.ai-translator-popup .${cls} {`);
    assert.ok(!/position:\s*absolute/.test(base), `${cls} 的位置应只在 header 块声明`);
  });
});

test('焦点只在需要时抢入弹窗（避免抢走页面输入框焦点）', () => {
  const src = readSource('content.js');
  assert.match(src, /function createTranslatorPopup\(originalText, options\)/, '必须支持按需聚焦');
  assert.match(src, /if \(shouldFocus\)/, 'focus() 必须受 shouldFocus 控制');
});
