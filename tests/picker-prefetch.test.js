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
  const start = src.indexOf(marker);
  assert.notStrictEqual(start, -1, `page-translate.js 缺少顶层函数 ${name}()`);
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

test('接线：进入选段模式即预取，退出/取消/还原即中止在途预取', () => {
  const enter = extractFunction('enterPickerMode');
  assert.match(enter, /startPickerPrefetch\(\)/, 'enterPickerMode 必须发起首屏预取');
  const exit = extractFunction('exitPickerMode');
  assert.match(exit, /stopPickerPrefetch\(\)/, 'exitPickerMode 必须取消在途预取');
  const revert = extractFunction('revertAll');
  assert.match(revert, /stopPickerPrefetch\(\)/, '还原整页同样要中止在途预取');
});

test('接线：点击先接管预取再翻译（否则退出模式会把点击命中的那次请求掐掉）', () => {
  const click = extractFunction('onPickerClick');
  const adoptAt = click.indexOf('adoptPickerPrefetch');
  assert.notStrictEqual(adoptAt, -1, '点击路径必须接管预取');
  assert.ok(adoptAt < click.indexOf('translatePickedBlock('),
    '接管必须在发起翻译之前：接管后该请求不再被退出模式取消');
  assert.ok(adoptAt < click.indexOf('translatePdfParagraph('),
    'PDF 段落路径同样要先接管');
});

test('接线：预取复用全页共享限流器 + content.js 建好的那一条长连接', () => {
  const src = read('page-translate.js');
  assert.match(src, /PrefetchPolicy\.getSharedLimiter\(\)/, '必须复用 #77 的全页共享限流器');
  assert.doesNotMatch(src, /PrefetchPolicy\.createLimiter\(/, '不得自建并发池（会把 2 路预算变成 4 路）');
  assert.match(src, /window\.__aiTranslatorStreamClient/, '预取必须复用 content.js 暴露的长连接客户端');
  assert.doesNotMatch(src, /StreamChannel\.createClient\(/,
    '不得另开第二条长连接（会绕过共享在途表/取消语义，也没有必要开两条端口）');

  // 加载顺序保证 content.js 先建好客户端；PDF viewer 直接加载脚本同样成立
  const content = read('content.js');
  assert.match(content, /window\.__aiTranslatorStreamClient\s*=\s*streamClient/,
    'content.js 必须把共享客户端暴露到这个全局');
  assert.match(content, /StreamChannel\.createClient\(/, '客户端由 content.js 负责创建');
  const manifestJs = JSON.parse(read('manifest.json')).content_scripts.flatMap((entry) => entry.js);
  const manifestContentAt = manifestJs.indexOf('content.js');
  const manifestPageAt = manifestJs.indexOf('page-translate.js');
  // 先各自断言存在：文件整体缺失时 -1 < 任何下标会假通过
  assert.notStrictEqual(manifestContentAt, -1, 'manifest 必须声明 content.js');
  assert.notStrictEqual(manifestPageAt, -1, 'manifest 必须声明 page-translate.js');
  assert.ok(manifestContentAt < manifestPageAt,
    'manifest 中 content.js 必须先于 page-translate.js');
  const html = read('pdf-viewer.html');
  const htmlContentAt = html.indexOf('src="content.js"');
  const htmlPageAt = html.indexOf('src="page-translate.js"');
  assert.notStrictEqual(htmlContentAt, -1, 'pdf-viewer.html 必须加载 content.js');
  assert.notStrictEqual(htmlPageAt, -1, 'pdf-viewer.html 必须加载 page-translate.js');
  assert.ok(htmlContentAt < htmlPageAt,
    'pdf-viewer.html 中 content.js 必须先于 page-translate.js');
});

test('接线：HTML 候选复用 collectLeafTextBlocks + buildTranslatableText（与点击同一把缓存键）', () => {
  const fn = extractFunction('collectPickerPrefetchCandidates');
  assert.match(fn, /collectLeafTextBlocks\(document\.body\)/, '候选必须复用块枚举设施');
  assert.match(fn, /buildTranslatableText\(/, '候选文本必须来自与点击完全相同的文本构造');
  assert.match(fn, /rankPickerPrefetchCandidates\(/, '候选必须经过视口/光标排序');
});

test('接线：PDF 只取当前页，翻页放弃旧页并按同一规则取新页', () => {
  const pdfCandidates = extractFunction('collectPdfPickerPrefetchCandidates');
  assert.match(pdfCandidates, /collectPdfParagraphs\(/, 'PDF 候选必须复用段落模型（点击就用它）');
  const start = extractFunction('startPickerPrefetch');
  assert.match(start, /currentPdfPage\(/, 'PDF 预取必须限定当前页');
  const turn = extractFunction('onPdfPageChange');
  assert.match(turn, /prefetchPickerPage\(/, '翻页后按同一规则为新页预取');
  const page = extractFunction('prefetchPickerPage');
  assert.match(page, /cancelPage\(/, '换页必须先放弃旧页的在途预取');
  assert.match(page, /prefetch\(/, '新页按同一规则重新取 ≤3 块');
  assert.match(page, /collectPdfPickerPrefetchCandidates\(/, '新页候选仍只来自该页自身');
});

test('点击命中：单块与 PDF 段落都有内存缓存快速路径（不出「正在翻译」、不重复请求）', () => {
  const leaf = extractFunction('translateSingleBlock');
  assert.match(leaf, /blockCache\.getCache\(text/, '块翻译必须先查内存缓存并直接插入');
  const pdf = extractFunction('translatePdfParagraph');
  assert.match(pdf, /blockCache\.getCache\(para\.text/, 'PDF 段落同样先查内存缓存');
});
