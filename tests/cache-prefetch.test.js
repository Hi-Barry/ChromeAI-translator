/**
 * 预取缓存语义（跨上下文）— 缓存上下文 × 翻译缓存的集成测试
 *
 * 规格 #72 / #73：预取产物只进内存、不写持久层；只有用户真的点击并命中它时，
 * 才提升为正式缓存条目落盘。接缝：CacheContext.setCache({ memoryOnly }) / getCache /
 * withCache + 注入的 fake chrome.storage.local 作为持久层；用重新 require 模拟新页面/新会话。
 */
const { test } = require('node:test');
const assert = require('node:assert');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setTimeout(r, 0));

const SYNC_CONFIG = {
  targetLanguage: 'zh-CN',
  translationMode: 'remote',
  apiKey: 'sk-test',
  model: 'deepseek-flash',
  customModel: '',
  apiBaseUrl: 'https://api.deepseek.com/v1'
};

function syncStorage(initial) {
  return {
    onChanged: { addListener() {} },
    get: async (defaults) => Object.assign({}, defaults, initial)
  };
}

async function withFakeStorage(fn) {
  const originalChrome = global.chrome;
  const store = {};
  global.chrome = {
    storage: {
      local: {
        get: async (key) => (store[key] !== undefined ? { [key]: store[key] } : {}),
        set: async (payload) => { Object.assign(store, payload); },
        remove: async (key) => { delete store[key]; }
      },
      onChanged: { addListener() {} }
    }
  };
  const cachePath = require.resolve('../translation-cache.js');
  const ctxPath = require.resolve('../cache-context.js');
  /** 模拟新页面：清掉模块级内存（LRU/镜像），只保留扩展存储里的持久层 */
  const loadSession = async () => {
    delete require.cache[cachePath];
    delete require.cache[ctxPath];
    const { CacheContext } = require('../cache-context.js');
    const ctx = CacheContext.create();
    ctx.bind(syncStorage(SYNC_CONFIG));
    await tick(); // 等 bind 的 storage.get 就绪
    return ctx;
  };
  try {
    return await fn({ store, loadSession });
  } finally {
    global.chrome = originalChrome;
    delete require.cache[cachePath];
    delete require.cache[ctxPath];
  }
}

test('预取产物只进内存：新上下文对同一原文仍会发请求', async () => {
  await withFakeStorage(async ({ store, loadSession }) => {
    const target = 'A prefetched sentence.';
    const sessionA = await loadSession();
    sessionA.setCache(target, '预取译文', { memoryOnly: true });
    await wait(700); // 留足防抖时间：预取若写了持久层，这里能看见
    assert.deepStrictEqual(store.translation_cache_v1 || {}, {}, '预取产物不得落盘');

    // 新会话（另一个页面）：内存里没有预取，持久层也没有 → 必须重新请求
    const sessionB = await loadSession();
    let fetched = 0;
    const result = await sessionB.withCache(target, async () => { fetched++; return '网络译文'; });
    assert.equal(result, '网络译文');
    assert.equal(fetched, 1, '预取产物不得跨上下文命中');
  });
});

test('预取产物被真实点击命中后提升为正式条目，新上下文直接命中不再请求', async () => {
  await withFakeStorage(async ({ store, loadSession }) => {
    const target = 'Another prefetched sentence.';
    const sessionA = await loadSession();
    sessionA.setCache(target, '预取译文', { memoryOnly: true });
    await wait(700);
    assert.deepStrictEqual(store.translation_cache_v1 || {}, {}, '预取阶段不落盘');

    // 用户真的点了它：getCache 是唯一命中口 → 提升为正式条目并落盘
    assert.equal(sessionA.getCache(target), '预取译文', '同一上下文里预取结果可命中');
    await wait(700);
    assert.strictEqual(
      (store.translation_cache_v1 || {})[require('../translation-cache.js').TranslationCache
        .cacheKey(target, 'zh-CN', { mode: 'remote', model: 'deepseek-flash', endpoint: 'https://api.deepseek.com/v1' })],
      '预取译文',
      '被真实命中后应提升落盘'
    );

    // 新上下文（第三个页面/会话）：直接命中，不再请求
    const sessionC = await loadSession();
    let fetched = 0;
    const result = await sessionC.withCache(target, async () => { fetched++; return '不应被调用'; });
    assert.equal(result, '预取译文');
    assert.equal(fetched, 0, '提升后应跨上下文命中，请求数不再增加');
  });
});

// ==================== 预取走 withCache：与真实点击共享在途请求 ====================

/** 可手动放行的 Promise，用来制造「预取还在途中，用户已经点了」 */
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('预取走 withCache 且没人点击时，结果只留在内存', async () => {
  await withFakeStorage(async ({ store, loadSession }) => {
    const target = 'Prefetched through withCache.';
    const session = await loadSession();
    await session.withCache(target, async () => '预取译文', { memoryOnly: true });
    await wait(700);
    assert.deepStrictEqual(store.translation_cache_v1 || {}, {}, '预取结果不得落盘');
  });
});

test('预取与真实点击共享在途请求：只发一次请求，点击后提升落盘', async () => {
  await withFakeStorage(async ({ store, loadSession }) => {
    const target = 'Shared in-flight sentence.';
    const session = await loadSession();
    let fetched = 0;
    const gate = deferred();

    const prefetch = session.withCache(target, async () => {
      fetched++;
      await gate.promise;
      return '预取译文';
    }, { memoryOnly: true });
    const click = session.withCache(target, async () => {
      fetched++;
      return '不应被调用';
    });
    gate.resolve();

    assert.deepStrictEqual(await Promise.all([prefetch, click]), ['预取译文', '预取译文']);
    assert.equal(fetched, 1, '预取与随后的真实点击必须共享同一次请求');
    await wait(700);
    assert.ok(Object.keys(store.translation_cache_v1 || {}).length > 0,
      '真实点击命中预取结果后应提升为正式条目落盘');

    const fresh = await loadSession();
    let refetched = 0;
    const result = await fresh.withCache(target, async () => { refetched++; return '不应被调用'; });
    assert.equal(result, '预取译文');
    assert.equal(refetched, 0, '提升后新上下文直接命中');
  });
});

// ==================== 预取之间的重复读不落盘（#72 评审 P1） ====================

test('再次进入选段模式重取同一批块：预取之间的重复读不得把未点击结果落盘', async () => {
  await withFakeStorage(async ({ store, loadSession }) => {
    const target = 'Prefetch the same block twice.';
    const session = await loadSession();
    await session.withCache(target, async () => '预取译文', { memoryOnly: true });
    await wait(700);
    assert.deepStrictEqual(store.translation_cache_v1 || {}, {}, '预取阶段不落盘');

    // 退出后再次进入选段模式：同一块再预取一次，命中内存里的预取产物
    const again = await session.withCache(target, async () => '不应被调用', { memoryOnly: true });
    assert.equal(again, '预取译文', '同上下文里预取结果仍可命中（不重复请求）');
    await wait(700);
    assert.deepStrictEqual(store.translation_cache_v1 || {},
      {}, '预取之间的重复读不得提升落盘（用户还没点击）');

    // 用户真的点击（非 memoryOnly 读命中）时才允许提升
    assert.equal(session.getCache(target), '预取译文');
    await wait(700);
    assert.ok(Object.keys(store.translation_cache_v1 || {}).length > 0,
      '用户真实读取命中后必须提升为正式条目');
  });
});
