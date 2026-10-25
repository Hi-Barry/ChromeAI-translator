/**
 * 缓存上下文持久层分支测试 — 用可注入的 fake TranslationCache 覆盖「命中持久层回填」与「未命中回填」
 *
 * 既有 tests/cache-context.test.js 的 fake storage 没有持久层 seam，
 * 只覆盖了 LRU 一半的查询顺序；这里补上 LRU → 持久层 → fetchFn 的完整顺序。
 */
const { test } = require('node:test');
const assert = require('node:assert');

/** 在 require 之前把 TranslationCache 换成 fake：cache-context.js 在模块顶层引用它 */
function withFakeCache(fake, fn) {
  const cachePath = require.resolve('../translation-cache.js');
  const ctxPath = require.resolve('../cache-context.js');
  const real = require.cache[cachePath];
  require.cache[cachePath] = {
    id: cachePath,
    filename: cachePath,
    loaded: true,
    exports: { TranslationCache: fake },
  };
  delete require.cache[ctxPath];
  try {
    const { CacheContext } = require('../cache-context.js');
    return fn(CacheContext);
  } finally {
    if (real) require.cache[cachePath] = real;
    else delete require.cache[cachePath];
    delete require.cache[ctxPath];
  }
}

function fakeStorage(initial) {
  return {
    onChanged: { addListener() {} },
    get: async (defaults) => Object.assign({}, defaults, initial),
  };
}

const DEPS = { targetLanguage: 'zh-CN', translationMode: 'REMOTE' };

test('持久层命中时直接返回，不发起网络请求，并回填内存 LRU', async () => {
  const persistedReads = [];
  const writes = [];
  const fake = {
    get: () => undefined,
    getPersisted: async (text) => {
      persistedReads.push(text);
      return '来自持久层的译文';
    },
    set: (text, lang, mode, value) => writes.push({ text, lang, mode, value }),
    clear() {},
    cacheKey: (t, l, m) => `${l}|${m}|${t}`,
  };
  await withFakeCache(fake, async (CacheContext) => {
    const ctx = CacheContext.create();
    ctx.bind(fakeStorage(DEPS));
    await new Promise((r) => setTimeout(r, 0));
    let fetched = 0;
    const value = await ctx.withCache('hello', async () => {
      fetched++;
      return '网络译文';
    });
    assert.equal(value, '来自持久层的译文');
    assert.equal(fetched, 0, '命中持久层不应发起请求');
    assert.deepStrictEqual(persistedReads, ['hello']);
    assert.equal(writes.length, 1, '命中后应回填内存 LRU');
    assert.equal(writes[0].value, '来自持久层的译文');
  });
});

test('持久层未命中时调用 fetchFn 并回填持久层', async () => {
  const writes = [];
  const fake = {
    get: () => undefined,
    getPersisted: async () => undefined,
    set: (text, lang, mode, value) => writes.push(value),
    clear() {},
    cacheKey: (t, l, m) => `${l}|${m}|${t}`,
  };
  await withFakeCache(fake, async (CacheContext) => {
    const ctx = CacheContext.create();
    ctx.bind(fakeStorage(DEPS));
    await new Promise((r) => setTimeout(r, 0));
    const value = await ctx.withCache('world', async () => '网络译文');
    assert.equal(value, '网络译文');
    assert.deepStrictEqual(writes, ['网络译文']);
  });
});
