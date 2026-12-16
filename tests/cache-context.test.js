/**
 * 缓存上下文模块测试 — cache store seam：注入 fake storage，覆盖状态订阅、键一致性、查询顺序
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CacheContext } = require('../cache-context.js');

function fakeStorage(initial) {
  const listeners = [];
  const data = Object.assign({}, initial);
  return {
    onChanged: { addListener: (fn) => listeners.push(fn) },
    get: async (defaults) => Object.assign({}, defaults, data),
    fire: (changes) => listeners.forEach((fn) => fn(changes, 'sync'))
  };
}

function setup(initial) {
  const storage = fakeStorage(initial);
  const ctx = CacheContext.create();
  ctx.bind(storage);
  return { storage, ctx };
}

/** bind() 的 storage.get 是异步的：等键维度就绪后再断言写入行为 */
const ready = () => new Promise((r) => setTimeout(r, 0));

// 远程模式 + 已配 Key → 生效引擎是 remote；模型/端点进键（见 cache-engine.test.js）
const DEPS = {
  targetLanguage: 'zh-CN',
  translationMode: 'remote',
  apiKey: 'sk-test',
  model: 'deepseek-flash',
  apiBaseUrl: 'https://api.deepseek.com/v1'
};

// ==================== 键与状态 ====================

test('bind 读取初始语言/模式，getCache 键与其一致', async () => {
  const { ctx } = setup(DEPS);
  let fetched = 0;
  const result = await ctx.withCache('hello', async () => { fetched++; return '你好'; });
  assert.equal(result, '你好');
  assert.equal(fetched, 1);
  // 第二次命中（同一语言/模式 → 同一键）
  const hit = await ctx.withCache('hello', async () => { fetched++; return '不应被调用'; });
  assert.equal(hit, '你好');
  assert.equal(fetched, 1);
});

test('切换目标语言后旧译文不命中（键含语言维度）', async () => {
  const { storage, ctx } = setup(DEPS);
  await ctx.withCache('hello', async () => '你好');
  storage.fire({ targetLanguage: { newValue: 'en' } });
  let fetched = 0;
  await ctx.withCache('hello', async () => { fetched++; return 'Hello'; });
  assert.equal(fetched, 1);
});

test('切换翻译模式后旧译文不命中（键含模式维度）', async () => {
  const { storage, ctx } = setup(DEPS);
  await ctx.withCache('hello', async () => '远程译文');
  storage.fire({ translationMode: { newValue: 'local' } });
  let fetched = 0;
  await ctx.withCache('hello', async () => { fetched++; return '本地译文'; });
  assert.equal(fetched, 1);
});

// ==================== setCache / getCache ====================

test('setCache 后 getCache 同步命中', async () => {
  const { ctx } = setup(DEPS);
  await ready();
  ctx.setCache('world', '世界');
  assert.equal(ctx.getCache('world'), '世界');
  assert.equal(ctx.getCache('其他文本'), undefined);
});

test('空结果不写入缓存', async () => {
  const { ctx } = setup(DEPS);
  let fetched = 0;
  await ctx.withCache('x', async () => { fetched++; return ''; });
  await ctx.withCache('x', async () => { fetched++; return 'y'; });
  assert.equal(fetched, 2);
});

// ==================== 查询顺序与回填 ====================

test('fetch 抛错时透传且不缓存', async () => {
  const { ctx } = setup(DEPS);
  await assert.rejects(
    ctx.withCache('boom', async () => { throw new Error('API 挂了'); }),
    /API 挂了/
  );
  assert.equal(ctx.getCache('boom'), undefined);
});

test('LRU 容量上限：超过 100 条逐出最旧条目', async () => {
  const { ctx } = setup(DEPS);
  await ready();
  for (let i = 0; i < 120; i++) {
    ctx.setCache('文本' + i, '译文' + i);
  }
  // 前 20 条被逐出，第 120 条在
  assert.equal(ctx.getCache('文本0'), undefined);
  assert.equal(ctx.getCache('文本119'), '译文119');
});

test('键维度未就绪时的写入被丢弃（避免产生永不可命中的条目）', async () => {
  const storage = fakeStorage({});
  const ctx = CacheContext.create();
  ctx.bind(storage);           // 故意不等就绪
  ctx.setCache('early', '早写');
  await ready();
  assert.equal(ctx.getCache('early'), undefined, '未就绪期间的写入不应进入缓存');
  ctx.setCache('early', '晚写');
  assert.equal(ctx.getCache('early'), '晚写', '就绪后的写入应正常命中');
});

// ==================== 同键在途去重 ====================

/** 可手动放行的 Promise，用来制造「两个调用同时停在取数中途」 */
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('同一缓存键的并发调用只取一次数，两个调用拿到同一结果', async () => {
  const { ctx } = setup(DEPS);
  await ready();
  let fetched = 0;
  const gate = deferred();
  const fetchFn = async () => { fetched++; await gate.promise; return '共享译文'; };

  const first = ctx.withCache('same', fetchFn);
  const second = ctx.withCache('same', fetchFn);
  gate.resolve();

  assert.deepStrictEqual(await Promise.all([first, second]), ['共享译文', '共享译文']);
  assert.equal(fetched, 1, '同键并发只能发一次请求');

  // 完成后从在途表移除：之后的调用直接命中缓存
  const later = await ctx.withCache('same', async () => { fetched++; return '不应被调用'; });
  assert.equal(later, '共享译文');
  assert.equal(fetched, 1);
});

test('不同缓存键的并发调用各自取数，不串结果', async () => {
  const { ctx } = setup(DEPS);
  await ready();
  let fetched = 0;
  const textA = async () => { fetched++; await Promise.resolve(); return '译A'; };
  const textB = async () => { fetched++; await Promise.resolve(); return '译B'; };
  const [a, b] = await Promise.all([ctx.withCache('A', textA), ctx.withCache('B', textB)]);
  assert.equal(a, '译A');
  assert.equal(b, '译B');
  assert.equal(fetched, 2);
});

test('取数失败也移除在途条目：同键不会永久挂住', async () => {
  const { ctx } = setup(DEPS);
  await ready();
  let attempts = 0;
  const failing = async () => { attempts++; throw new Error('API 挂了'); };

  const settled = await Promise.allSettled([
    ctx.withCache('boom', failing),
    ctx.withCache('boom', failing)
  ]);
  assert.deepStrictEqual(settled.map((r) => r.status), ['rejected', 'rejected']);
  assert.equal(attempts, 1, '并发失败共享同一个在途 Promise');

  // 在途条目必须被移除，否则这个键会永远返回上次的失败（或永远挂住）
  await assert.rejects(ctx.withCache('boom', failing), /API 挂了/);
  assert.equal(attempts, 2, '失败后下一次调用应重新发起请求');
});

// ==================== 作废未发车的在途条目（排队中的预取被取消） ====================

test('forgetInFlight：排队的预取被取消后，同键真实请求重新发车而不是接续在途 Promise', async () => {
  const { ctx } = setup(DEPS);
  await ready();
  const gate = deferred();
  let realFetches = 0;

  const prefetch = ctx.withCache('queued', async () => {
    await gate.promise;
    return '预取译文';
  }, { memoryOnly: true });
  assert.equal(ctx.forgetInFlight('queued'), true, '纯预取的在途条目必须能作废');
  assert.equal(ctx.forgetInFlight('queued'), false, '已作废的条目不会重复作废');

  const real = ctx.withCache('queued', async () => {
    realFetches++;
    return '真实译文';
  }, { memoryOnly: false });
  assert.equal(ctx.forgetInFlight('queued'), false, '真实请求已接续的条目不得作废');

  gate.resolve();
  assert.deepStrictEqual(
    await Promise.all([real, prefetch]),
    ['真实译文', '预取译文'],
    '真实请求必须拿到自己的结果（而不是被取消的预取 Promise）'
  );
  assert.equal(realFetches, 1, '作废后真实请求必须重新发车一次');
});
