/**
 * 非流式入口的「进行中骨架」（ticket #76 / spec #99）
 *
 * 规格 #99 Testing Decisions：不再用正则扫描业务源码/CSS 断言实现细节。
 *  - 区块/PDF 骨架的扫光动画、减少动态效果静止、绝对定位/pointer-events 等样式契约：
 *    scripts/e2e/smoke.mjs 真实计算样式断言
 *  - PDF 单段骨架插入顺序、缓存命中不出骨架、批量不插骨架：下方对真实顶层函数注入依赖的行为测试
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// ==================== PDF 单段：进行中骨架，译文到达后一次性定位 ====================

const ROOT_DIR = path.join(__dirname, '..');
function readPageTranslate() {
  return fs.readFileSync(path.join(ROOT_DIR, 'page-translate.js'), 'utf8');
}
function extractPageFunction(name) {
  const code = readPageTranslate();
  const marker = 'function ' + name + '(';
  let start = code.indexOf(marker);
  assert.notStrictEqual(start, -1, `page-translate.js 缺少顶层函数 ${name}()`);
  if (code.slice(start - 6, start) === 'async ') start -= 6;
  const open = code.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++;
    else if (code[i] === '}') {
      depth--;
      if (depth === 0) return code.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${name}() 花括号不配平`);
}
function compilePageFunction(name, deps) {
  const names = Object.keys(deps);
  return new Function(...names, 'return ' + extractPageFunction(name))(...names.map((n) => deps[n]));
}
function makeFakeDocument(pageEl) {
  return {
    createElement() {
      const node = {
        className: '',
        attrs: {},
        styles: {},
        style: {
          setProperty(k, v) { node.styles[k] = v; },
          removeProperty(k) { delete node.styles[k]; }
        },
        setAttribute(k, v) { node.attrs[k] = v; },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(node.attrs, k) ? node.attrs[k] : null; }
      };
      return node;
    },
    appendChild() {}
  };
}

test('PDF 单段（行为）：等待网络前先插骨架，完成后摘骨架再一次性插入真实浮层', async () => {
  const order = [];
  const limiterCalls = [];
  const inserted = [];
  const pdf = compilePageFunction('translatePdfParagraph', {
    MIN_TEXT_LENGTH: 2,
    findExistingPdfBox: () => null,
    pageGeneration: { epoch: () => 1, isCurrent: () => true },
    blockCache: {
      getCache: () => undefined,
      withCache: (text, fetchFn) => Promise.resolve().then(fetchFn)
        .then((res) => (res && res.value !== undefined ? res.value : res))
    },
    createPdfPendingSkeleton: () => {
      order.push('skeleton');
      return { remove: () => order.push('skeleton-remove') };
    },
    pickerPrefetchLimiter: {
      run: (fn, options) => { limiterCalls.push(options); return fn(); }
    },
    translateWithSplitting: async () => {
      order.push('request');
      return { translation: 'translated', mode: 'remote' };
    },
    insertPdfTranslationBox: (pageEl, para, translation) => {
      order.push('insert');
      inserted.push(translation);
      return {};
    },
    pageActualMode: ''
  });
  const pending = pdf({}, { text: 'A paragraph long enough' }, null, { pending: true });
  assert.deepStrictEqual(order, ['skeleton'], '骨架必须在等待网络之前同步插入');
  await pending;
  assert.deepStrictEqual(order, ['skeleton', 'request', 'skeleton-remove', 'insert'],
    '骨架由 finally 摘除后，真实浮层才一次性插入（不边流边重排）');
  assert.deepStrictEqual(limiterCalls, [{ user: true }]);
  assert.deepStrictEqual(inserted, ['translated']);
});

test('PDF 单段（行为）：内存缓存命中时直接出浮层，不建骨架、不发请求', async () => {
  let skeletonCalls = 0;
  let requestCalls = 0;
  const inserted = [];
  const pdf = compilePageFunction('translatePdfParagraph', {
    MIN_TEXT_LENGTH: 2,
    findExistingPdfBox: () => null,
    pageGeneration: { epoch: () => 1, isCurrent: () => true },
    blockCache: {
      getCache: () => 'cached translation',
      withCache: () => { requestCalls++; return Promise.resolve(); }
    },
    createPdfPendingSkeleton: () => { skeletonCalls++; return { remove() {} }; },
    pickerPrefetchLimiter: { run: (fn) => fn() },
    translateWithSplitting: async () => ({ translation: 'x', mode: 'remote' }),
    insertPdfTranslationBox: (pageEl, para, translation) => { inserted.push(translation); return {}; },
    pageActualMode: ''
  });
  await pdf({}, { text: 'Cached paragraph text' }, null, { pending: true });
  assert.strictEqual(skeletonCalls, 0, '缓存命中不得出现骨架');
  assert.strictEqual(requestCalls, 0, '缓存命中不得重复请求');
  assert.deepStrictEqual(inserted, ['cached translation']);
});

test('PDF 批量（行为）：翻译本页调用翻译段落时不传 pending（不逐段插骨架）', async () => {
  const pageEl = { getBoundingClientRect: () => ({ top: 0, bottom: 400, left: 0, right: 500 }) };
  const calls = [];
  const bulk = compilePageFunction('translatePdfVisiblePages', {
    isPdfViewerPage: () => true,
    document: { querySelectorAll: () => [pageEl] },
    window: { innerHeight: 800 },
    groupPdfParagraphs: () => [
      { text: 'First bullet', left: 0, top: 10, right: 100, bottom: 30 },
      { text: 'Second bullet', left: 0, top: 40, right: 100, bottom: 60 }
    ],
    isTranslatablePdfBlock: () => true,
    Toast: { show() {} },
    pageGeneration: { epoch: () => 1, isCurrent: () => true },
    translatePdfParagraph: (pageElArg, para, blocks, options) => {
      calls.push({ pageEl: pageElArg, para, blocks, options });
      return Promise.resolve();
    },
    console: { warn() {} }
  });
  await bulk();
  assert.strictEqual(calls.length, 2);
  calls.forEach((call) => {
    assert.strictEqual(call.pageEl, pageEl);
    assert.ok(Array.isArray(call.blocks) && call.blocks.length === 2, '批量翻译传入同页分组块');
    assert.strictEqual(call.options, undefined, '批量翻译不得传 { pending: true }');
  });
});

test('PDF 骨架构造（行为）：独立类名、绝对定位、不拦截点击、不盖过整页 UI', () => {
  const pageEl = {
    children: [],
    style: { setProperty(k, v) { this[k] = v; } },
    appendChild(node) { this.children.push(node); return node; }
  };
  const fakeDocument = makeFakeDocument(pageEl);
  const create = compilePageFunction('createPdfPendingSkeleton', {
    document: fakeDocument,
    window: { getComputedStyle: () => ({ position: 'static' }) }
  });
  const box = create(pageEl, { left: 10, top: 20, right: 90, bottom: 44 });
  assert.strictEqual(box.className, 'ai-pdf-translation-pending');
  assert.strictEqual(box.getAttribute('data-ai-translated'), 'pending');
  assert.strictEqual(box.getAttribute('aria-hidden'), 'true');
  assert.strictEqual(box.styles.left, '10px');
  assert.strictEqual(box.styles.top, '20px');
  assert.strictEqual(box.styles.width, '80px');
  assert.strictEqual(box.styles.height, '24px');
  assert.strictEqual(pageEl.children.length, 1);
  assert.strictEqual(pageEl.style.position, 'relative', '页面 static 时必须补 relative 作为定位基准');
});
