/**
 * 可信输入守卫（审计 P1）：页面脚本不得用合成事件驱动选区翻译/预取
 *
 * 威胁：content.js 的 mouseup 监听不校验 event.isTrusted 时，页面可以用
 * 「程序化选区 + document.dispatchEvent(new MouseEvent('mouseup'))」在用户根本没点的
 * 情况下弹出翻译图标并触发一次 ≤100 码点的预取外发（消耗用户配额）。
 *
 * 接缝：handleMouseUp 是 content.js 内 IIFE 的顶层函数，node 里不能 require 整个文件
 * （顶层就碰 window/chrome）。这里沿用 tests/picker-prefetch.test.js 的既有手法——
 * 按函数名截取真实源码，把自由变量当作依赖注入后执行，断言的是**真实实现**。
 *
 * 只断言外部可观察行为：合成事件是否读取选区/排定图标与预取；真实事件是否照常放行。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** 按名字截出 content.js 里的顶层函数（含 function 关键字，花括号配对） */
function extractFunction(name) {
  const src = read('content.js');
  const marker = 'function ' + name + '(';
  const start = src.indexOf(marker);
  assert.notStrictEqual(start, -1, `content.js 缺少顶层函数 ${name}()`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${name}() 花括号不配对`);
}

/** handleMouseUp 的自由变量即依赖（document / 计时器 / 选区读取 / 图标与预取入口） */
const DEPS = [
  'document', 'selectionIcon', 'mouseUpTimer', 'setTimeout', 'clearTimeout',
  'getSelectedText', 'selectedText', 'reusePopupForNewTranslation',
  'removeSelectionIcon', 'createSelectionIcon'
];

function compileHandleMouseUp(overrides = {}) {
  const env = Object.assign({
    document: { getElementById: () => null },
    selectionIcon: null,
    mouseUpTimer: null,
    setTimeout: (fn) => { env.scheduled = fn; return 1; },
    clearTimeout: () => {},
    getSelectedText: () => { env.selectedReads++; return 'hello world'; },
    selectedText: '',
    reusePopupForNewTranslation: () => { env.reused++; },
    removeSelectionIcon: () => {},
    createSelectionIcon: () => { env.icons++; }
  }, overrides);
  env.selectedReads = 0;
  env.reused = 0;
  env.icons = 0;
  env.scheduled = null;
  const fn = new Function(...DEPS, 'return ' + extractFunction('handleMouseUp'))(...DEPS.map((n) => env[n]));
  return { fn, env };
}

test('合成 mouseup（isTrusted=false）不读取选区、不排定图标/预取', () => {
  const { fn, env } = compileHandleMouseUp();
  fn({ isTrusted: false, target: null, clientX: 10, clientY: 20 });

  assert.strictEqual(env.selectedReads, 0, '合成事件不得读取选区');
  assert.strictEqual(env.scheduled, null, '合成事件不得安排图标/预取流程');
  assert.strictEqual(env.icons, 0, '合成事件不得触发图标与随后的预取外发');
});

test('真实 mouseup（isTrusted=true）照常放行：读取选区并创建图标（随后发起预取）', () => {
  const { fn, env } = compileHandleMouseUp();
  fn({ isTrusted: true, target: null, clientX: 10, clientY: 20 });

  assert.ok(env.scheduled, '200ms 防抖计时器必须被安排');
  env.scheduled();
  assert.strictEqual(env.selectedReads, 1, '真实事件必须读取选区');
  assert.strictEqual(env.icons, 1,
    '真实事件经过防抖后必须创建图标（createSelectionIcon 内含 startSelectionPrefetch）');
});
