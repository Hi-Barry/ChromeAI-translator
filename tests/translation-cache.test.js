/**
 * T5a - 翻译缓存模块测试
 * 只测模块界面外部行为：键构造（语言维度）、LRU 逐出、清空语义
 * （node 环境无 indexedDB，持久化路径自动降级，由手工验证覆盖）
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { TranslationCache } = require('../translation-cache.js');

test('键包含 targetLanguage 维度', () => {
  const k1 = TranslationCache.cacheKey('hello', 'zh-CN', 'remote');
  const k2 = TranslationCache.cacheKey('hello', 'en', 'remote');
  assert.notStrictEqual(k1, k2);
  assert.strictEqual(k1, 'zh-CN|remote|hello');
});

test('键包含 mode 维度', () => {
  const k1 = TranslationCache.cacheKey('hello', 'zh-CN', 'local');
  const k2 = TranslationCache.cacheKey('hello', 'zh-CN', 'remote');
  assert.notStrictEqual(k1, k2);
});

test('不同语言不互相命中', () => {
  TranslationCache.clear();
  TranslationCache.set('hello', 'zh-CN', 'remote', '你好');
  assert.strictEqual(TranslationCache.get('hello', 'zh-CN', 'remote'), '你好');
  assert.strictEqual(TranslationCache.get('hello', 'en', 'remote'), undefined);
});

test('set 后可 get，重复 set 更新值', () => {
  TranslationCache.clear();
  TranslationCache.set('a', 'zh-CN', 'remote', '1');
  TranslationCache.set('a', 'zh-CN', 'remote', '2');
  assert.strictEqual(TranslationCache.get('a', 'zh-CN', 'remote'), '2');
});

test('LRU 逐出最旧键（含访问提升）', () => {
  TranslationCache.clear();
  // 填满缓存
  for (let i = 0; i < TranslationCache.MAX_SIZE; i++) {
    TranslationCache.set('t' + i, 'zh-CN', 'remote', 'v' + i);
  }
  // 访问 t0 提升为最近使用
  assert.strictEqual(TranslationCache.get('t0', 'zh-CN', 'remote'), 'v0');
  // 再插入一条 → 应逐出 t1（最久未使用），t0 保留
  TranslationCache.set('new', 'zh-CN', 'remote', 'vnew');
  assert.strictEqual(TranslationCache.get('t0', 'zh-CN', 'remote'), 'v0');
  assert.strictEqual(TranslationCache.get('t1', 'zh-CN', 'remote'), undefined);
  assert.strictEqual(TranslationCache.get('new', 'zh-CN', 'remote'), 'vnew');
});

test('clear 清空内存缓存', () => {
  TranslationCache.set('x', 'zh-CN', 'remote', 'y');
  TranslationCache.clear();
  assert.strictEqual(TranslationCache.get('x', 'zh-CN', 'remote'), undefined);
});

test('未命中返回 undefined', () => {
  TranslationCache.clear();
  assert.strictEqual(TranslationCache.get('nope', 'zh-CN', 'remote'), undefined);
});

test('getPersisted 在无 indexedDB 环境降级为 undefined', async () => {
  TranslationCache.clear();
  const r = await TranslationCache.getPersisted('anything', 'zh-CN', 'remote');
  assert.strictEqual(r, undefined);
});

// ==================== 扩展存储后端（chrome.storage.local） ====================

test('chrome.storage.local 可用时，持久层写入扩展存储而不是页面 IndexedDB', async () => {
  const originalChrome = global.chrome;
  const store = {};
  const writes = [];
  global.chrome = {
    storage: {
      local: {
        get: async function (key) {
          const out = {};
          if (store[key] !== undefined) out[key] = store[key];
          return out;
        },
        set: async function (payload) {
          writes.push(payload);
          Object.keys(payload).forEach(function (k) { store[k] = payload[k]; });
        },
        remove: async function (key) { delete store[key]; }
      },
      onChanged: { addListener: function () {} }
    }
  };
  try {
    delete require.cache[require.resolve('../translation-cache.js')];
    const { TranslationCache } = require('../translation-cache.js');
    TranslationCache.set('跨站文本', 'zh-CN', 'remote', '译文');
    await new Promise(function (r) { setTimeout(r, 700); }); // 等防抖写回
    assert.ok(writes.length > 0, '应写回扩展存储');
    const key = Object.keys(store)[0];
    assert.equal(key, 'translation_cache_v1');
    assert.equal(store[key][TranslationCache.cacheKey('跨站文本', 'zh-CN', 'remote')], '译文');

    // 新实例（模拟另一个站点的内容脚本）能从同一扩展存储读到
    delete require.cache[require.resolve('../translation-cache.js')];
    const { TranslationCache: fresh } = require('../translation-cache.js');
    const hit = await fresh.getPersisted('跨站文本', 'zh-CN', 'remote');
    assert.equal(hit, '译文', '跨站应命中同一份扩展存储缓存');
  } finally {
    global.chrome = originalChrome;
    delete require.cache[require.resolve('../translation-cache.js')];
  }
});

test('外部删除存储键后，内存镜像与 LRU 一起失效', async () => {
  const originalChrome = global.chrome;
  let listener = null;
  const store = { translation_cache_v1: {} };
  global.chrome = {
    storage: {
      local: {
        get: async function (key) { return store[key] !== undefined ? { [key]: store[key] } : {}; },
        set: async function (payload) { Object.assign(store, payload); },
        remove: async function (key) { delete store[key]; }
      },
      onChanged: { addListener: function (fn) { listener = fn; } }
    }
  };
  try {
    delete require.cache[require.resolve('../translation-cache.js')];
    const { TranslationCache } = require('../translation-cache.js');
    TranslationCache.set('待清除', 'zh-CN', 'remote', '值');
    await new Promise(function (r) { setTimeout(r, 700); });
    assert.equal(TranslationCache.get('待清除', 'zh-CN', 'remote'), '值');
    // 设置页删除键 → onChanged 广播
    delete store.translation_cache_v1;
    listener({ translation_cache_v1: { oldValue: {} } }, 'local');
    assert.equal(TranslationCache.get('待清除', 'zh-CN', 'remote'), undefined, '内存 LRU 应被清空');
  } finally {
    global.chrome = originalChrome;
    delete require.cache[require.resolve('../translation-cache.js')];
  }
});

test('持久层容量上限：超过上限时淘汰最旧条目', async () => {
  const originalChrome = global.chrome;
  const store = { translation_cache_v1: {} };
  global.chrome = {
    storage: {
      local: {
        get: async function (key) { return store[key] !== undefined ? { [key]: store[key] } : {}; },
        set: async function (payload) { Object.assign(store, payload); },
        remove: async function (key) { delete store[key]; }
      },
      onChanged: { addListener: function () {} }
    }
  };
  try {
    delete require.cache[require.resolve('../translation-cache.js')];
    const { TranslationCache } = require('../translation-cache.js');
    for (let i = 0; i < 810; i++) {
      TranslationCache.set('text-' + i, 'zh-CN', 'remote', 'v' + i);
    }
    await new Promise(function (r) { setTimeout(r, 800); });
    const stored = store.translation_cache_v1 || {};
    const count = Object.keys(stored).length;
    assert.ok(count <= 800, '持久层条目数应不超过上限，实际 ' + count);
    assert.ok(count > 700, '应保留大部分条目，实际 ' + count);
  } finally {
    global.chrome = originalChrome;
    delete require.cache[require.resolve('../translation-cache.js')];
  }
});

test('IndexedDB 升级被阻塞（onblocked）时降级为未命中而不是挂起', async () => {
  const original = global.indexedDB;
  let blockedHandler = null;
  global.indexedDB = {
    open: function () {
      const req = {};
      Object.defineProperty(req, 'onblocked', { set: function (fn) { blockedHandler = fn; } });
      setTimeout(function () { if (blockedHandler) blockedHandler(); }, 0);
      return req;
    }
  };
  try {
    // 每次调用都重新 require 以获得干净的模块内 _db 缓存
    delete require.cache[require.resolve('../translation-cache.js')];
    const { TranslationCache } = require('../translation-cache.js');
    const started = Date.now();
    const result = await TranslationCache.getPersisted('hello', 'zh-CN', 'remote');
    const elapsed = Date.now() - started;
    assert.equal(result, undefined, '阻塞时应视为未命中');
    assert.ok(elapsed < 3000, '不应挂起（实测 ' + elapsed + 'ms）');
  } finally {
    global.indexedDB = original;
    delete require.cache[require.resolve('../translation-cache.js')];
  }
});
