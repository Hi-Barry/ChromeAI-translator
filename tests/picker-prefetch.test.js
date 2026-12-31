/**
 * 选段模式预取（spec #72 决策 13–20 / ticket #78）
 *
 * 接缝说明：page-translate.js 是经典脚本 IIFE，node 里不能 require（顶层就碰 window/chrome）。
 * 仓内既有做法（tests/prefetch-wiring.test.js 的 extractBody）是按函数名从源码截取函数体，
 * 注入依赖后直接执行。这里沿用同一手法：断言的是**真实源码里的函数**，不是另写一份实现。
 *   - rankPickerPrefetchCandidates(candidates, cursor, viewport)   纯几何排序
 *   - decidePickerPrefetch(text, codeFragments, config)            门控（复用 PrefetchPolicy）
 *   - createPickerPrefetcher(deps)                                 编排（依赖全注入）
 *
 * 只断言外部可观察行为：候选集合与顺序、发出去几次请求、请求参数（memoryOnly）、
 * cancel/bump 是否被调用。不断言内部变量名。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const { PrefetchPolicy } = require('../prefetch-policy.js');
const { getEffectiveMode, TRANSLATION_MODE } = require('../config.js');
const { CacheContext } = require('../cache-context.js');

/** 从 page-translate.js 里按名字截出顶层函数（含 function 关键字，花括号配对） */
function extractFunction(name) {
  const src = read('page-translate.js');
  const marker = 'function ' + name + '(';
  let start = src.indexOf(marker);
  assert.notStrictEqual(start, -1, `page-translate.js 缺少顶层函数 ${name}()`);
  if (src.slice(start - 6, start) === 'async ') start -= 6;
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

/** 把截出来的函数编译成可调用函数（参数名即依赖名） */
function compile(name, deps = {}) {
  const names = Object.keys(deps);
  const fn = new Function(...names, 'return ' + extractFunction(name))(...names.map((n) => deps[n]));
  assert.strictEqual(typeof fn, 'function', `${name}() 未能编译成函数`);
  return fn;
}

const rank = (candidates, cursor, viewport) =>
  compile('rankPickerPrefetchCandidates')(candidates, cursor, viewport);

/** 候选：order 是文档顺序（自上而下、同一行从左到右） */
const block = (order, top, extra = {}) => Object.assign({
  order: order,
  text: 'block-' + order,
  left: 40,
  top: top,
  right: 400,
  bottom: top + 20,
}, extra);

const VIEWPORT = { width: 800, height: 600 };

// ==================== 枚举与排序 ====================

test('排序：首屏之外（与视口无交集）的块被排除', () => {
  const picked = rank([
    block(0, -200),   // 完全在视口上方
    block(1, 100),    // 视口内
    block(2, 700),    // 完全在视口下方
    block(3, -10),    // 顶部部分可见（下沿在视口内）：仍在首屏
  ], null, VIEWPORT);
  assert.deepStrictEqual(picked.map((c) => c.text), ['block-1', 'block-3']);
});

test('排序：横向在视口外的块也被排除', () => {
  const picked = rank([
    block(0, 100, { left: -300, right: -20 }),
    block(1, 100),
  ], null, VIEWPORT);
  assert.deepStrictEqual(picked.map((c) => c.text), ['block-1']);
});

test('排序：没有光标位置时自上而下（保持文档顺序）', () => {
  const picked = rank([block(0, 40), block(1, 200), block(2, 400)], null, VIEWPORT);
  assert.deepStrictEqual(picked.map((c) => c.text), ['block-0', 'block-1', 'block-2']);
});

test('排序：有光标位置时按到光标的距离升序（光标附近优先）', () => {
  const cursor = { x: 100, y: 120 };
  const picked = rank([
    block(0, 500),            // 最远
    block(1, 200),            // 中等
    block(2, 100, { top: 100, bottom: 120, left: 80, right: 200 }), // 光标就在里面
  ], cursor, VIEWPORT);
  assert.deepStrictEqual(picked.map((c) => c.text), ['block-2', 'block-1', 'block-0']);
});

test('排序：距离相同时按文档顺序（排序稳定，不抖动）', () => {
  const cursor = { x: 400, y: 300 };
  const picked = rank([
    block(0, 100, { left: 40, right: 300 }),    // 上
    block(1, 100, { left: 500, right: 760 }),   // 上（右边）
    block(2, 500, { left: 40, right: 300 }),    // 下
    block(3, 500, { left: 500, right: 760 }),   // 下（右边）
  ], cursor, VIEWPORT);
  // 0/1 与 2/3 各自等距 → 文档顺序决定先后
  assert.deepStrictEqual(picked.map((c) => c.text), ['block-0', 'block-1', 'block-2', 'block-3']);
});

// ==================== 门槛与门控（复用 PrefetchPolicy.decide） ====================

const decidePrefetch = (text, codeFragments, config) =>
  compile('decidePickerPrefetch', { PrefetchPolicy, getEffectiveMode, TRANSLATION_MODE })(
    text, codeFragments, config);

const REMOTE_CONFIG = { translationMode: 'remote', apiKey: 'sk-test', prefetchTranslation: true };

test('门控：远程模式 + 开关开 + 短文本才预取', () => {
  assert.deepStrictEqual(decidePrefetch('A short sentence.', null, REMOTE_CONFIG),
    { prefetch: true, reason: 'ok' });
  // 配置里没有 prefetchTranslation 时按默认开（与 DEFAULT_CONFIG 一致）
  assert.strictEqual(decidePrefetch('A short sentence.', null,
    { translationMode: 'remote', apiKey: 'sk-test' }).prefetch, true);
});

test('门控：本地模式不预取', () => {
  assert.strictEqual(decidePrefetch('A short sentence.', null,
    { translationMode: 'local', apiKey: 'sk-test', prefetchTranslation: true }).reason, 'mode');
});

test('门控：选了远程但没配 API Key（实际生效本地）不预取', () => {
  assert.strictEqual(decidePrefetch('A short sentence.', null,
    { translationMode: 'remote', apiKey: '   ', prefetchTranslation: true }).reason, 'mode');
});

test('门控：开关关闭后不预取（即便远程模式）', () => {
  assert.strictEqual(decidePrefetch('A short sentence.', null,
    { translationMode: 'remote', apiKey: 'sk-test', prefetchTranslation: false }).reason, 'disabled');
});

test('门槛：超过 100 码点不预取（99/100 通过，101 不通过）', () => {
  assert.strictEqual(decidePrefetch('a'.repeat(99), null, REMOTE_CONFIG).prefetch, true);
  assert.strictEqual(decidePrefetch('a'.repeat(100), null, REMOTE_CONFIG).prefetch, true);
  assert.strictEqual(decidePrefetch('a'.repeat(101), null, REMOTE_CONFIG).reason, 'too-long');
});

test('门槛：含 [[cN]] 占位符的混合块按代码片段实际长度计入', () => {
  const text = 'Run the following command before pushing: [[c0]]';
  // 占位符本身只有 6 个字符，但代码片段很长 → 合计超过 100 码点，不该预取
  assert.strictEqual(
    decidePrefetch(text, ['git commit -m "a long commit message that blows the budget"'],
      REMOTE_CONFIG).reason, 'too-long');
  // 同一段文本 + 短代码片段 → 仍是短文本，可以预取
  assert.strictEqual(decidePrefetch(text, ['+x'], REMOTE_CONFIG).prefetch, true);
});

// ==================== 预取编排（依赖全注入） ====================

const flush = () => new Promise((r) => setTimeout(r, 0));

const alwaysOk = () => ({ prefetch: true, reason: 'ok' });

/** 缓存上下文的 storage 区域 fake（get 返回 Promise 即视为 MV3 形态） */
function fakeSyncStorage(initial) {
  return {
    onChanged: { addListener() {} },
    get: async (defaults) => Object.assign({}, defaults, initial)
  };
}

const REMOTE_DEPS = {
  targetLanguage: 'zh-CN',
  translationMode: 'remote',
  apiKey: 'sk-test',
  model: 'deepseek-flash',
  customModel: '',
  apiBaseUrl: 'https://api.deepseek.com/v1'
};

/** 真实的 CacheContext（在途去重/取消语义都在它里面，不能用 fake 顶替） */
async function realCache() {
  const cache = CacheContext.create();
  cache.bind(fakeSyncStorage(REMOTE_DEPS));
  await flush(); // 等 bind 的 storage.get 就绪（未就绪时不读写）
  return cache;
}

/** 假的缓存上下文：契约与真实 CacheContext.withCache 一致 */
function fakeCache() {
  const calls = [];
  return {
    calls,
    withCache(text, fetchFn, options) {
      calls.push({ text, options });
      return Promise.resolve().then(fetchFn);
    },
  };
}

/** 假的预取限流器：手动 flush 才发车，用来观察排队与取消 */
function fakeLimiter() {
  const queue = [];
  const api = {
    bumped: [],
    queued: queue,
    run(fn, options) {
      return new Promise((resolve, reject) => queue.push({ fn, options, resolve, reject }));
    },
    bump(key) {
      api.bumped.push(key);
      return true;
    },
    /** 先让 withCache → run 的微任务链跑到队列上，再逐轮发车，直到队列不再有新任务 */
    async flush() {
      for (let round = 0; round < 8; round++) {
        await flush();
        const batch = queue.splice(0);
        batch.forEach((entry) => {
          Promise.resolve().then(entry.fn).then(entry.resolve, entry.reject);
        });
      }
      await flush();
    },
  };
  return api;
}

/** 假的预取请求：返回 { promise, cancel }，记录 cancel 是否被调用 */
function fakeRequests() {
  const calls = [];
  return {
    calls,
    request(text) {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      const record = {
        text,
        cancelled: false,
        resolve: (value) => resolve(value),
        reject: (err) => reject(err),
        cancel() {
          record.cancelled = true;
        },
      };
      calls.push(record);
      return { promise, cancel: () => record.cancel() };
    },
  };
}

function makePrefetcher(overrides = {}) {
  const deps = Object.assign({
    cache: fakeCache(),
    limiter: fakeLimiter(),
    requests: fakeRequests(),
    decide: alwaysOk,
  }, overrides);
  const create = compile('createPickerPrefetcher');
  const prefetcher = create({
    cache: deps.cache,
    limiter: deps.limiter,
    decide: deps.decide,
    request: deps.requests.request,
  });
  return { prefetcher, ...deps };
}

const candidate = (text, extra = {}) => Object.assign({ text, codeFragments: null }, extra);

test('编排：一次最多预取 3 个块（候选再多也只发 3 条请求）', async () => {
  const { prefetcher, requests, limiter } = makePrefetcher();
  const started = prefetcher.prefetch([
    candidate('one'), candidate('two'), candidate('three'), candidate('four'), candidate('five'),
  ], 'html');
  await limiter.flush();
  assert.strictEqual(started, 3);
  assert.deepStrictEqual(requests.calls.map((r) => r.text), ['one', 'two', 'three']);
});

test('编排：门槛不过的候选不占额度（继续往后取满 3 个短块）', async () => {
  const long = 'a'.repeat(101);
  const decide = (text) => (text === long ? { prefetch: false, reason: 'too-long' } : alwaysOk());
  const { prefetcher, requests, limiter } = makePrefetcher({ decide });
  const started = prefetcher.prefetch([
    candidate(long), candidate('one'), candidate('two'), candidate('three'),
  ], 'html');
  await limiter.flush();
  assert.strictEqual(started, 3);
  assert.deepStrictEqual(requests.calls.map((r) => r.text), ['one', 'two', 'three']);
});

test('编排：门控把代码占位符长度交给 decide（预取与点击用同一段文本）', async () => {
  const seen = [];
  const decide = (text, codeFragments) => {
    seen.push({ text, codeFragments });
    return alwaysOk();
  };
  const { prefetcher, limiter } = makePrefetcher({ decide });
  prefetcher.prefetch([candidate('mixed [[c0]]', { codeFragments: ['--fix'] })], 'html');
  await limiter.flush();
  assert.deepStrictEqual(seen, [{ text: 'mixed [[c0]]', codeFragments: ['--fix'] }]);
});

test('编排：预取结果只进内存（withCache 的 memoryOnly 通道）', async () => {
  const { prefetcher, cache, limiter } = makePrefetcher();
  prefetcher.prefetch([candidate('one')], 'html');
  await limiter.flush();
  assert.strictEqual(cache.calls.length, 1);
  assert.strictEqual(cache.calls[0].options && cache.calls[0].options.memoryOnly, true);
});

test('编排：同一个块不会被重复预取（再次进入模式不再发请求）', async () => {
  const { prefetcher, requests, limiter } = makePrefetcher();
  prefetcher.prefetch([candidate('one')], 'html');
  await limiter.flush();
  assert.strictEqual(prefetcher.prefetch([candidate('one')], 'html'), 0);
  await limiter.flush();
  assert.strictEqual(requests.calls.length, 1);
});

test('编排：预取失败完全静默（不抛出、不产生未处理拒绝）', async () => {
  const { prefetcher, requests, limiter } = makePrefetcher();
  prefetcher.prefetch([candidate('boom')], 'html');
  await limiter.flush();
  requests.calls[0].reject(new Error('mock failure'));
  await flush();
  // 走到这里即未被未处理拒绝打断；再发下一块不受影响
  assert.strictEqual(prefetcher.prefetch([candidate('next')], 'html'), 1);
  await limiter.flush();
  assert.deepStrictEqual(requests.calls.map((r) => r.text), ['boom', 'next']);
});

test('编排：预取失败后同一段文本仍可再次预取（失败不得永久记成「取过」）', async () => {
  const { prefetcher, requests, limiter } = makePrefetcher();
  prefetcher.prefetch([candidate('flaky')], 'html');
  await limiter.flush();
  requests.calls[0].reject(new Error('mock failure'));
  await flush();

  assert.strictEqual(prefetcher.prefetch([candidate('flaky')], 'html'), 1,
    '失败后再次进入选段模式必须能重新预取同一段文本');
  await limiter.flush();
  assert.strictEqual(requests.calls.filter((r) => r.text === 'flaky').length, 2);
});

test('编排：退出模式取消在途预取（真正中止，而不是放着跑完）', async () => {
  const { prefetcher, requests, limiter } = makePrefetcher();
  prefetcher.prefetch([candidate('inflight')], 'html');
  await limiter.flush();
  assert.strictEqual(requests.calls.length, 1);
  prefetcher.cancelAll();
  assert.strictEqual(requests.calls[0].cancelled, true);
});

test('编排：退出模式时还在排队的预取不再发车', async () => {
  const { prefetcher, requests, limiter } = makePrefetcher();
  prefetcher.prefetch([candidate('queued')], 'html');
  prefetcher.cancelAll();
  await limiter.flush();
  assert.strictEqual(requests.calls.length, 0);
});

test('回归：取消排队中的预取后，同一文本的真实请求必须重新发车（不得接到 cancelled）', async () => {
  const cache = await realCache();
  const requests = fakeRequests();
  const limiter = fakeLimiter();
  const prefetcher = compile('createPickerPrefetcher')({
    cache,
    limiter,
    decide: alwaysOk,
    request: requests.request
  });

  // 预取停在限流器队列里（还没发车），此时取消 → 队列里的任务会按 cancelled 抛错
  prefetcher.prefetch([candidate('cancelled queued block')], 'html');
  await flush();
  assert.strictEqual(requests.calls.length, 0, '预取应还在排队（用例前提）');
  prefetcher.cancelAll();

  // 用户随后真的点了同一段文本：真实请求走 withCache（非 memoryOnly）
  let realFetches = 0;
  const gate = (() => {
    let release;
    const promise = new Promise((r) => { release = r; });
    return { promise, release };
  })();
  const click = cache.withCache('cancelled queued block', async () => {
    realFetches++;
    await gate.promise;
    return '真实请求译文';
  }, { memoryOnly: false });

  // 队列轮到的旧预取任务在这里按 cancelled 抛错（旧实现会把真实请求一起带走）
  await limiter.flush();

  // 旧预取迟到结算不得删掉真实请求刚登记的在途条目：第二次真实读取仍要共享同一次请求
  const concurrent = cache.withCache('cancelled queued block', async () => {
    realFetches++;
    return '不应被调用';
  }, { memoryOnly: false });

  gate.release();
  assert.strictEqual(await click, '真实请求译文', '真实请求必须拿到自己的结果，而不是 cancelled');
  assert.strictEqual(await concurrent, '真实请求译文', '真实请求的在途条目必须仍在共享表里');
  assert.strictEqual(realFetches, 1, '取消的预取不得让真实请求重复发车');
});

test('编排：点击接管的预取不被退出模式取消，并把排队任务提到队首', async () => {
  const { prefetcher, requests, limiter } = makePrefetcher();
  prefetcher.prefetch([candidate('clicked'), candidate('other')], 'html');
  assert.strictEqual(prefetcher.adopt(['clicked']), 1);
  assert.deepStrictEqual(limiter.bumped, ['clicked']);
  await limiter.flush();
  const byText = (t) => requests.calls.filter((r) => r.text === t);
  prefetcher.cancelAll();
  assert.strictEqual(byText('clicked')[0].cancelled, false);
  assert.strictEqual(byText('other')[0].cancelled, true);
});

test('编排：翻页只放弃上一页的预取，新页照常预取；旧页可再次进入预取', async () => {
  const { prefetcher, requests, limiter } = makePrefetcher();
  prefetcher.prefetch([candidate('page-one-a')], 'pdf:1');
  await limiter.flush();
  prefetcher.prefetch([candidate('page-two-a')], 'pdf:2');
  await limiter.flush();
  prefetcher.cancelPage('pdf:1');
  const byText = (t) => requests.calls.filter((r) => r.text === t);
  assert.strictEqual(byText('page-one-a')[0].cancelled, true);
  assert.strictEqual(byText('page-two-a')[0].cancelled, false);
  // 旧页的在途被放弃后，回到旧页可以重新预取（而不是永远记成「取过」）
  assert.strictEqual(prefetcher.prefetch([candidate('page-one-a')], 'pdf:1'), 1);
  await limiter.flush();
  assert.strictEqual(byText('page-one-a').length, 2);
});

// ==================== 接线（源码级守卫；端到端行为由 scripts/e2e/smoke.mjs 证明） ====================

test('接线：还原整页时退出选区模式并中止在途预取（行为）', () => {
  const activeCalls = [];
  const revertActive = compile('revertAll', {
    pickerActive: true,
    exitPickerMode: () => activeCalls.push('exit'),
    pageGeneration: { invalidate: () => activeCalls.push('invalidate') },
    stopPickerPrefetch: () => activeCalls.push('stopPrefetch'),
    revertPdfTranslations: () => activeCalls.push('revertPdf'),
    document: { querySelectorAll: () => [] },
    debugLog() {},
    LOG_PREFIX: '[test]'
  });
  revertActive();
  assert.deepStrictEqual(activeCalls, ['exit', 'invalidate', 'stopPrefetch', 'revertPdf'],
    '还原整页必须先干净退出选区模式，再作废代际并中止在途预取');

  const idleCalls = [];
  const revertIdle = compile('revertAll', {
    pickerActive: false,
    exitPickerMode: () => idleCalls.push('exit'),
    pageGeneration: { invalidate: () => idleCalls.push('invalidate') },
    stopPickerPrefetch: () => idleCalls.push('stopPrefetch'),
    revertPdfTranslations: () => idleCalls.push('revertPdf'),
    document: { querySelectorAll: () => [] },
    debugLog() {},
    LOG_PREFIX: '[test]'
  });
  revertIdle();
  assert.deepStrictEqual(idleCalls, ['invalidate', 'stopPrefetch', 'revertPdf'],
    '未进入选区模式时只还原并中止预取');
});

test('接线：点击先冲刷命中 → 接管预取 → 发起翻译 → 退出模式（过期选区只退出零请求）', async () => {
  const selection = { kind: 'block', anchorBlock: { id: 'b' } };
  const makeClick = (overrides = {}) => compile('onPickerClick', Object.assign({
    pickerActive: true,
    isPdfViewerPage: () => false,
    currentPdfPara: null,
    flushPendingPickerMove: (x, y) => overrides._calls.push(['flush', x, y]),
    pickerEngine: { isSelectionValid: (s) => s === selection },
    currentPick: selection,
    adoptPickerPrefetchSelection: (s) => overrides._calls.push(['adopt', s]),
    translatePickedSelection: (s) => {
      overrides._calls.push(['translate', s]);
      return Promise.resolve({ translated: 1 });
    },
    exitPickerMode: () => overrides._calls.push(['exit']),
    Toast: { show() {} },
    console: { warn() {} },
    LOG_PREFIX: '[test]'
  }, overrides.deps || {}));
  const event = () => ({ target: null, clientX: 12, clientY: 34, preventDefault() {}, stopPropagation() {} });

  const calls = [];
  makeClick({ _calls: calls })(event());
  await Promise.resolve();
  assert.deepStrictEqual(calls.map((c) => c[0]),
    ['flush', 'adopt', 'translate', 'exit'],
    '接管必须在发起翻译之前：接管后该请求不再被退出模式取消；清空选区后退出');
  assert.deepStrictEqual(calls[0], ['flush', 12, 34]);

  const staleCalls = [];
  makeClick({
    _calls: staleCalls,
    deps: { pickerEngine: { isSelectionValid: () => false }, currentPick: selection }
  })(event());
  await Promise.resolve();
  assert.deepStrictEqual(staleCalls.map((c) => c[0]), ['flush', 'exit'],
    '快照重建后的过期选区不得翻译旧元素：只退出、零请求');

  const blankCalls = [];
  makeClick({ _calls: blankCalls, deps: { currentPick: null } })(event());
  await Promise.resolve();
  assert.deepStrictEqual(blankCalls.map((c) => c[0]), ['flush', 'exit'],
    '点空白只退出，不接管、不翻译');
});

test('接线：PDF 点击路径先接管预取再翻译段落并退出', async () => {
  const calls = [];
  const click = compile('onPickerClick', {
    pickerActive: true,
    isPdfViewerPage: () => true,
    currentPdfPara: { pageEl: {}, para: { text: 'PDF text' } },
    adoptPickerPrefetchTexts: (texts) => calls.push(['adopt', texts]),
    translatePdfParagraph: (pageEl, para, blocks, options) => {
      calls.push(['translatePdf', blocks, options]);
      return Promise.resolve();
    },
    exitPickerMode: () => calls.push(['exit']),
    Toast: { show() {} },
    console: { warn() {} },
    LOG_PREFIX: '[test]'
  });
  click({ target: null, preventDefault() {}, stopPropagation() {} });
  await Promise.resolve();
  assert.deepStrictEqual(calls.map((c) => c[0]), ['adopt', 'translatePdf', 'exit']);
  assert.deepStrictEqual(calls[0][1], ['PDF text']);
  assert.deepStrictEqual(calls[1][2], { pending: true });
});

test('接线：预取复用全页共享限流器与 content.js 的长连接客户端（行为）', async () => {
  const sharedLimiter = { run() {}, bump() {} };
  const requestFn = () => {};
  const captured = [];
  const get = compile('getPickerPrefetcher', {
    pickerPrefetcher: null,
    createPickerPrefetcher: (deps) => {
      captured.push(deps);
      return { prefetch() {}, adopt() {}, cancelAll() {}, cancelPage() {} };
    },
    blockCache: { withCache() {}, forgetInFlight() {} },
    pickerPrefetchLimiter: sharedLimiter,
    PICKER_PREFETCH_MAX: 3,
    decidePickerPrefetch: () => ({ prefetch: true, reason: 'ok' }),
    pickerPrefetchConfig: { translationMode: 'remote' },
    pickerPrefetchRequest: requestFn
  });
  const first = get();
  const second = get();
  assert.strictEqual(first, second, '预取编排器惰性单例');
  assert.strictEqual(captured.length, 1);
  assert.strictEqual(captured[0].limiter, sharedLimiter, '必须复用全页共享限流器（不自建并发池）');
  assert.strictEqual(captured[0].request, requestFn);
  assert.strictEqual(captured[0].max, 3);
  assert.strictEqual(typeof captured[0].decide, 'function');

  // pickerPrefetchRequest：复用 content.js 暴露的那一条长连接，并带出实际生效模式
  const modes = [];
  const requests = [];
  const client = {
    request(text, options) {
      requests.push({ text, options });
      return {
        promise: Promise.resolve({ translation: 'translated', mode: 'remote' }),
        cancel() {}
      };
    }
  };
  const req = compile('pickerPrefetchRequest', {
    window: { __aiTranslatorStreamClient: client },
    recordResponseMode: (mode) => modes.push(mode)
  });
  const handle = req('Hello');
  assert.deepStrictEqual(requests, [{ text: 'Hello', options: {} }]);
  assert.deepStrictEqual(await handle.promise, { translation: 'translated', mode: 'remote' });
  assert.deepStrictEqual(modes, ['remote']);
  assert.strictEqual(typeof handle.cancel, 'function');
});

test('接线：HTML 候选直接读取引擎快照（与点击同源文本；普通块换算视口、fixed 块用视口坐标）', () => {
  const blocks = [
    { element: {}, order: 0, text: 'One [[c0]]', codeFragments: ['--fix'], fixedAnchored: false,
      rect: { left: 40, top: 160, right: 400, bottom: 180, width: 360, height: 20 } },
    { element: {}, order: 1, text: 'Fixed block', codeFragments: [], fixedAnchored: true,
      rect: { left: 40, top: 40, right: 400, bottom: 60, width: 360, height: 20 } },
    { element: {}, order: 2, text: 'Below fold', codeFragments: [], fixedAnchored: false,
      rect: { left: 40, top: 1200, right: 400, bottom: 1220, width: 360, height: 20 } },
    { element: {}, order: 3, text: 'Off screen X', codeFragments: [], fixedAnchored: false,
      rect: { left: 900, top: 160, right: 1100, bottom: 180, width: 200, height: 20 } }
  ];
  const fn = compile('collectPickerPrefetchCandidates', {
    pickerEngine: { getBlocks: () => blocks },
    window: { innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 100 },
    pickerCursor: null,
    rankPickerPrefetchCandidates: rank
  });
  const result = fn();
  assert.deepStrictEqual(result.map((c) => c.text), ['One [[c0]]', 'Fixed block']);
  assert.strictEqual(result[0].top, 60, '普通块文档坐标必须减去滚动偏移换算为视口坐标');
  assert.strictEqual(result[0].left, 40);
  assert.deepStrictEqual(result[0].codeFragments, ['--fix'], '代码片段与点击提取保持同一份');
  assert.strictEqual(result[1].top, 40, 'fixed 祖先上下文块直接使用视口坐标');
  assert.strictEqual(result[0].order, 0);

  const empty = compile('collectPickerPrefetchCandidates', { pickerEngine: null })();
  assert.deepStrictEqual(empty, [], '没有引擎快照时不产生候选');
});

test('接线：点击接管预取按选区 blocks 取引擎文本（容器可一次接管多块）', () => {
  const seen = [];
  const blocks = [
    { element: 'a', text: 'Alpha' },
    { element: 'b', text: 'Beta' }
  ];
  const fn = compile('adoptPickerPrefetchSelection', {
    pickerPrefetcher: {},
    pickerEngine: {
      getBlocks: () => blocks,
      extractText: (el) => ({ text: 'fresh:' + el })
    },
    adoptPickerPrefetchTexts: (texts) => seen.push(texts)
  });
  fn({ blocks: ['a', 'b', 'c'] });
  assert.deepStrictEqual(seen, [['Alpha', 'Beta', 'fresh:c']]);
  seen.length = 0;
  fn(null);
  assert.deepStrictEqual(seen, []);
});

test('接线：PDF 预取候选只来自当前页段落模型（行为）', () => {
  const paras = [
    { text: 'Keep this paragraph on page one', left: 10, top: 20, right: 100, bottom: 40 },
    { text: 'x', left: 0, top: 0, right: 1, bottom: 1 },
    { text: 'Short table cell', left: 0, top: 50, right: 10, bottom: 60 }
  ];
  const pageEl = { getBoundingClientRect: () => ({ left: 100, top: 200 }) };
  const fn = compile('collectPdfPickerPrefetchCandidates', {
    collectPdfParagraphs: (page) => { assert.strictEqual(page, pageEl); return paras; },
    MIN_TEXT_LENGTH: 2,
    isTranslatablePdfBlock: (p) => p.text !== 'Short table cell',
    pickerCursor: null,
    rankPickerPrefetchCandidates: rank,
    window: { innerWidth: 800, innerHeight: 600 }
  });
  const result = fn(pageEl);
  assert.deepStrictEqual(result.map((c) => c.text), ['Keep this paragraph on page one']);
  assert.strictEqual(result[0].left, 110);
  assert.strictEqual(result[0].top, 220);
  assert.strictEqual(result[0].codeFragments, null);
  assert.deepStrictEqual(fn(null), [], '没有页面时不产生候选');
});

test('接线：PDF 翻页先取消旧页在途预取再按新页候选重新预取（行为）', () => {
  const cancelled = [];
  const prefetched = [];
  const candidates = [{ text: 'Page two', codeFragments: null }];
  const make = (previousKey) => compile('prefetchPickerPage', {
    pickerPrefetchPage: previousKey,
    pickerPrefetcher: { cancelPage: (key) => cancelled.push(key) },
    getPickerPrefetcher: () => ({ prefetch: (list, key) => prefetched.push([list, key]) }),
    collectPdfPickerPrefetchCandidates: () => candidates
  });
  const pageEl = { id: 'page-2' };
  make('pdf:1')(pageEl, 'pdf:2');
  assert.deepStrictEqual(cancelled, ['pdf:1'], '换页必须先放弃旧页的在途预取');
  assert.deepStrictEqual(prefetched, [[candidates, 'pdf:2']], '新页候选只来自该页自身');
  cancelled.length = 0;
  prefetched.length = 0;
  make('pdf:2')(pageEl, 'pdf:2');
  assert.deepStrictEqual(cancelled, [], '同一页不重复 cancelPage');
  assert.deepStrictEqual(prefetched, [[candidates, 'pdf:2']]);
});

test('接线：进入选区模式的预取按模式分流（PDF 当前页 / HTML 引擎快照）', async () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const pdfPages = [];
  const pdfPage = { id: 'page-1' };
  const pdfStart = compile('startPickerPrefetch', {
    pickerPrefetchPage: 'old',
    bindPdfPageWatch: () => {},
    window: { loadConfig: () => Promise.resolve({ prefetchTranslation: true }) },
    pickerActive: true,
    isPdfViewerPage: () => true,
    currentPdfPage: () => pdfPage,
    pdfPageKey: () => 'pdf:1',
    prefetchPickerPage: (page, key) => pdfPages.push([page, key]),
    pickerPrefetchConfig: null,
    pickerPrefetcher: null,
    getPickerPrefetcher: () => ({ prefetch() {} }),
    collectPickerPrefetchCandidates: () => []
  });
  pdfStart();
  await tick();
  assert.deepStrictEqual(pdfPages, [[pdfPage, 'pdf:1']], 'PDF 只预取当前页');

  const htmlCalls = [];
  const htmlCandidates = [{ text: 'HTML block', codeFragments: [] }];
  const htmlStart = compile('startPickerPrefetch', {
    pickerPrefetchPage: 'old',
    bindPdfPageWatch: () => {},
    window: { loadConfig: () => Promise.resolve({ prefetchTranslation: true }) },
    pickerActive: true,
    isPdfViewerPage: () => false,
    currentPdfPage: () => null,
    pdfPageKey: () => '',
    prefetchPickerPage: () => { throw new Error('HTML 不应走 PDF 预取'); },
    pickerPrefetchConfig: null,
    pickerPrefetcher: null,
    getPickerPrefetcher: () => ({ prefetch: (list, key) => htmlCalls.push([list, key]) }),
    collectPickerPrefetchCandidates: () => htmlCandidates
  });
  htmlStart();
  await tick();
  assert.deepStrictEqual(htmlCalls, [[htmlCandidates, 'html']], 'HTML 用引擎快照候选');
});

test('接线：PDF 翻页防抖后旧页取消、新页预取，同页滚动不重复发（行为）', () => {
  const prefetched = [];
  const make = (currentKey) => compile('onPdfPageChange', {
    pickerActive: true,
    isPdfViewerPage: () => true,
    pdfPageWatchTimer: null,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    pickerPrefetchConfig: { prefetchTranslation: true },
    currentPdfPage: () => ({ id: 'page-2' }),
    pdfPageKey: () => 'pdf:2',
    pickerPrefetchPage: currentKey,
    prefetchPickerPage: (page, key) => prefetched.push(key)
  });
  make('pdf:1')();
  assert.deepStrictEqual(prefetched, ['pdf:2']);
  prefetched.length = 0;
  make('pdf:2')();
  assert.deepStrictEqual(prefetched, [], '同页内滚动不产生新请求');
});

test('点击命中（行为）：单块与 PDF 段落都有内存缓存快速路径（不出骨架、不重复请求）', async () => {
  const inserted = [];
  let withCacheCalls = 0;
  const single = compile('translateSingleBlock', {
    getExtractEngine: () => ({
      extractText: () => ({ text: 'Cached text', codeFragments: [], translatable: true })
    }),
    blockCache: {
      getCache: () => 'cached translation',
      withCache: () => { withCacheCalls++; return Promise.resolve(); }
    },
    CodeFragments: { restore: (t) => t },
    insertTranslation: (el, text) => inserted.push(text),
    pageActualMode: ''
  });
  const blockEl = { hasAttribute: () => false, setAttribute() {}, removeAttribute() {} };
  await single(blockEl, {});
  assert.strictEqual(withCacheCalls, 0, '单块命中内存缓存不得重复请求');
  assert.deepStrictEqual(inserted, ['cached translation']);

  const pdfInserted = [];
  let pdfWithCacheCalls = 0;
  const pdf = compile('translatePdfParagraph', {
    MIN_TEXT_LENGTH: 2,
    findExistingPdfBox: () => null,
    pageGeneration: { epoch: () => 1, isCurrent: () => true },
    blockCache: {
      getCache: () => 'cached pdf translation',
      withCache: () => { pdfWithCacheCalls++; return Promise.resolve(); }
    },
    createPdfPendingSkeleton: () => { throw new Error('缓存命中不得创建骨架'); },
    pickerPrefetchLimiter: { run: (fn) => fn() },
    translateWithSplitting: async () => ({ translation: 'x', mode: 'remote' }),
    insertPdfTranslationBox: (pageEl, para, translation) => { pdfInserted.push(translation); return {}; },
    pageActualMode: ''
  });
  await pdf({}, { text: 'PDF cached paragraph' }, null, { pending: true });
  assert.strictEqual(pdfWithCacheCalls, 0, 'PDF 段落命中内存缓存不得重复请求');
  assert.deepStrictEqual(pdfInserted, ['cached pdf translation']);
});
