/**
 * T5a - 翻译缓存模块测试
 * 只测模块界面外部行为：键构造（语言/引擎维度）、LRU 逐出、清空语义、预取条目的内存/落盘语义
 * （node 环境无 indexedDB，持久化路径自动降级为 no-op；扩展存储分支用注入的 fake chrome.storage 覆盖）
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { TranslationCache } = require('../translation-cache.js');

// 引擎描述：本地模式不带模型维度；远程模式带「模型 + 端点」标识（端点由模块内摘要成短串）
const LOCAL = { mode: 'local' };
const REMOTE = { mode: 'remote', model: 'deepseek-flash', endpoint: 'https://api.deepseek.com/v1' };

// ==================== 键构造：版本 + 引擎维度 ====================

test('键带缓存版本号前缀，旧格式键自然失效', () => {
  const key = TranslationCache.cacheKey('hello', 'zh-CN', REMOTE);
  assert.strictEqual(key, 'v2|zh-CN|remote:deepseek-flash:eqmmgf|hello');
  assert.notStrictEqual(key, 'zh-CN|remote|hello', '旧格式键不得复用');
});

test('端点摘要：尾斜杠与 host 大小写归一，不同端点摘要不同', () => {
  assert.strictEqual(TranslationCache.endpointDigest('https://api.deepseek.com/v1/'), 'eqmmgf');
  assert.strictEqual(TranslationCache.endpointDigest(' HTTPS://API.DEEPSEEK.COM/v1 '), 'eqmmgf');
  assert.notStrictEqual(TranslationCache.endpointDigest('https://proxy.example.com/v1'), 'eqmmgf');
});

test('键包含 targetLanguage 维度', () => {
  const k1 = TranslationCache.cacheKey('hello', 'zh-CN', REMOTE);
  const k2 = TranslationCache.cacheKey('hello', 'en', REMOTE);
  assert.notStrictEqual(k1, k2);
  assert.ok(k1.includes('|zh-CN|'));
});

test('键包含 mode 维度', () => {
  const k1 = TranslationCache.cacheKey('hello', 'zh-CN', LOCAL);
  const k2 = TranslationCache.cacheKey('hello', 'zh-CN', REMOTE);
  assert.notStrictEqual(k1, k2);
});

test('本地模式不含模型/端点维度（换模型不该让本地产物失效）', () => {
  const plain = TranslationCache.cacheKey('hello', 'zh-CN', { mode: 'local' });
  const withModel = TranslationCache.cacheKey('hello', 'zh-CN',
    { mode: 'local', model: 'deepseek-flash', endpoint: 'https://api.deepseek.com/v1' });
  assert.strictEqual(plain, withModel);
});

test('不同模型不互相命中', () => {
  TranslationCache.clear();
  const otherModel = { mode: 'remote', model: 'glm-5.3', endpoint: REMOTE.endpoint };
  TranslationCache.set('hello', 'zh-CN', REMOTE, '你好');
  assert.strictEqual(TranslationCache.get('hello', 'zh-CN', REMOTE), '你好');
  assert.strictEqual(TranslationCache.get('hello', 'zh-CN', otherModel), undefined);
});

test('修改 API 端点后旧译文不命中', () => {
  TranslationCache.clear();
  const otherEndpoint = { mode: 'remote', model: REMOTE.model, endpoint: 'https://proxy.example.com/v1' };
  TranslationCache.set('hello', 'zh-CN', REMOTE, '你好');
  assert.strictEqual(TranslationCache.get('hello', 'zh-CN', otherEndpoint), undefined);
});

test('不同语言不互相命中', () => {
  TranslationCache.clear();
  TranslationCache.set('hello', 'zh-CN', REMOTE, '你好');
  assert.strictEqual(TranslationCache.get('hello', 'zh-CN', REMOTE), '你好');
  assert.strictEqual(TranslationCache.get('hello', 'en', REMOTE), undefined);
});

test('set 后可 get，重复 set 更新值', () => {
  TranslationCache.clear();
  TranslationCache.set('a', 'zh-CN', REMOTE, '1');
  TranslationCache.set('a', 'zh-CN', REMOTE, '2');
  assert.strictEqual(TranslationCache.get('a', 'zh-CN', REMOTE), '2');
});

test('LRU 逐出最旧键（含访问提升）', () => {
  TranslationCache.clear();
  // 填满缓存
  for (let i = 0; i < TranslationCache.MAX_SIZE; i++) {
    TranslationCache.set('t' + i, 'zh-CN', REMOTE, 'v' + i);
  }
  // 访问 t0 提升为最近使用
  assert.strictEqual(TranslationCache.get('t0', 'zh-CN', REMOTE), 'v0');
  // 再插入一条 → 应逐出 t1（最久未使用），t0 保留
  TranslationCache.set('new', 'zh-CN', REMOTE, 'vnew');
  assert.strictEqual(TranslationCache.get('t0', 'zh-CN', REMOTE), 'v0');
  assert.strictEqual(TranslationCache.get('t1', 'zh-CN', REMOTE), undefined);
  assert.strictEqual(TranslationCache.get('new', 'zh-CN', REMOTE), 'vnew');
});

test('clear 清空内存缓存', () => {
  TranslationCache.set('x', 'zh-CN', REMOTE, 'y');
  TranslationCache.clear();
  assert.strictEqual(TranslationCache.get('x', 'zh-CN', REMOTE), undefined);
});

test('未命中返回 undefined', () => {
  TranslationCache.clear();
  assert.strictEqual(TranslationCache.get('nope', 'zh-CN', REMOTE), undefined);
});

test('getPersisted 在无 indexedDB 环境降级为 undefined', async () => {
  TranslationCache.clear();
  const r = await TranslationCache.getPersisted('anything', 'zh-CN', REMOTE);
  assert.strictEqual(r, undefined);
});

// ==================== 扩展存储后端（chrome.storage.local） ====================

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 注入 fake chrome.storage.local（跨「会话」共享同一份 store），并重新加载模块。
 * fn 内可用 freshCache() 模拟新页面/新会话（模块级 LRU 与镜像都重新开始）。
 */
async function withFakeStorage(fn) {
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
  const cachePath = require.resolve('../translation-cache.js');
  const freshCache = () => {
    delete require.cache[cachePath];
    return require('../translation-cache.js').TranslationCache;
  };
  try {
    return await fn({ TranslationCache: freshCache(), freshCache, store, writes });
  } finally {
    global.chrome = originalChrome;
    delete require.cache[cachePath];
  }
}

test('chrome.storage.local 可用时，持久层写入扩展存储而不是页面 IndexedDB', async () => {
  await withFakeStorage(async ({ TranslationCache: cache, freshCache, store, writes }) => {
    cache.set('跨站文本', 'zh-CN', REMOTE, '译文');
    await wait(700); // 等防抖写回
    assert.ok(writes.length > 0, '应写回扩展存储');
    const key = Object.keys(store)[0];
    assert.equal(key, 'translation_cache_v1');
    assert.equal(store[key][cache.cacheKey('跨站文本', 'zh-CN', REMOTE)], '译文');

    // 新实例（模拟另一个站点的内容脚本）能从同一扩展存储读到
    const fresh = freshCache();
    const hit = await fresh.getPersisted('跨站文本', 'zh-CN', REMOTE);
    assert.equal(hit, '译文', '跨站应命中同一份扩展存储缓存');
  });
});

test('旧版本写入的条目升级后不再命中，且没有迁移逻辑被执行', async () => {
  await withFakeStorage(async ({ TranslationCache: cache, store }) => {
    // 旧格式键（v1：targetLanguage|mode|text）里躺着当年写下的译文
    store.translation_cache_v1 = { 'zh-CN|remote|hello': '旧模型译文' };
    const hit = await cache.getPersisted('hello', 'zh-CN', REMOTE);
    assert.equal(hit, undefined, '新键不应命中旧版本条目');
    assert.equal(store.translation_cache_v1['zh-CN|remote|hello'], '旧模型译文',
      '不做迁移：旧条目原样保留，等待容量淘汰');
  });
});

test('外部删除存储键后，内存镜像与 LRU 一起失效', async () => {
  await withFakeStorage(async ({ TranslationCache: cache, store }) => {
    // withFakeStorage 的 onChanged 是空实现，这里单独注入能拿到监听器的版本
    let listener = null;
    global.chrome.storage.onChanged = { addListener: function (fn) { listener = fn; } };
    cache.set('待清除', 'zh-CN', REMOTE, '值');
    await wait(700);
    assert.equal(cache.get('待清除', 'zh-CN', REMOTE), '值');
    // 设置页删除键 → onChanged 广播
    delete store.translation_cache_v1;
    listener({ translation_cache_v1: { oldValue: {} } }, 'local');
    assert.equal(cache.get('待清除', 'zh-CN', REMOTE), undefined, '内存 LRU 应被清空');
  });
});

// ==================== 预取语义：只进内存，命中后提升落盘 ====================

test('预取产物只进内存：不写持久层，新上下文仍会重新请求', async () => {
  await withFakeStorage(async ({ TranslationCache: cache, freshCache, store }) => {
    cache.set('预取文本', 'zh-CN', REMOTE, '预取译文', { memoryOnly: true });
    await wait(700); // 留足防抖时间：若有任何写盘动作，这里能看见
    assert.deepStrictEqual(store.translation_cache_v1 || {}, {}, '预取条目不应落盘');
    assert.strictEqual(cache.get('预取文本', 'zh-CN', REMOTE), '预取译文', '同一上下文里内存命中');

    // 新上下文（另一个页面/会话）：LRU 为空，持久层里也没有预取产物
    const fresh = freshCache();
    assert.strictEqual(await fresh.getPersisted('预取文本', 'zh-CN', REMOTE), undefined,
      '预取产物不得跨上下文命中');
  });
});

test('预取条目被真实命中时提升为正式条目落盘，新上下文直接命中', async () => {
  await withFakeStorage(async ({ TranslationCache: cache, freshCache, store }) => {
    cache.set('预取文本', 'zh-CN', REMOTE, '预取译文', { memoryOnly: true });
    await wait(700);
    assert.deepStrictEqual(store.translation_cache_v1 || {}, {}, '预取阶段不应落盘');

    // 用户点击 → get 命中（唯一命中口）→ 提升为正式条目
    assert.strictEqual(cache.get('预取文本', 'zh-CN', REMOTE), '预取译文');
    await wait(700);
    const persisted = (store.translation_cache_v1 || {})[cache.cacheKey('预取文本', 'zh-CN', REMOTE)];
    assert.strictEqual(persisted, '预取译文', '命中后应提升为正式条目落盘');

    // 新上下文里直接命中，不再需要请求
    const fresh = freshCache();
    assert.strictEqual(await fresh.getPersisted('预取文本', 'zh-CN', REMOTE), '预取译文');
  });
});

test('持久层容量上限：超过上限时淘汰最旧条目', async () => {
  await withFakeStorage(async ({ TranslationCache: cache, store }) => {
    for (let i = 0; i < 810; i++) {
      cache.set('text-' + i, 'zh-CN', REMOTE, 'v' + i);
    }
    await wait(800);
    const stored = store.translation_cache_v1 || {};
    const count = Object.keys(stored).length;
    assert.ok(count <= 800, '持久层条目数应不超过上限，实际 ' + count);
    assert.ok(count > 700, '应保留大部分条目，实际 ' + count);
  });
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
    const { TranslationCache: cache } = require('../translation-cache.js');
    const started = Date.now();
    const result = await cache.getPersisted('hello', 'zh-CN', REMOTE);
    const elapsed = Date.now() - started;
    assert.equal(result, undefined, '阻塞时应视为未命中');
    assert.ok(elapsed < 3000, '不应挂起（实测 ' + elapsed + 'ms）');
  } finally {
    global.indexedDB = original;
    delete require.cache[require.resolve('../translation-cache.js')];
  }
});
