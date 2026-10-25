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

const DEPS = { targetLanguage: 'zh-CN', translationMode: 'REMOTE' };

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
  await ctx.withCache('hello', async () => '本地译文');
  storage.fire({ translationMode: { newValue: 'LOCAL' } });
  let fetched = 0;
  await ctx.withCache('hello', async () => { fetched++; return '新译文'; });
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
