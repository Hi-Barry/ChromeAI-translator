/**
 * 缓存上下文引擎记账测试 — 用可注入的 fake TranslationCache 观察「按哪个引擎记账」
 *
 * 规格（#72 / #73）：缓存键里带缓存版本与模型标识（模型 + 端点摘要），
 * 并且按**实际生效引擎**记账——远程没配 Key 时后台实际跑的是本地，
 * 本地产物就必须记在 local 名下；之后配好 Key 不能被当作远程译文复用。
 *
 * 接缝：CacheContext（cache store seam）+ 可注入的 fake TranslationCache，
 * 只断言写下去/查出来的引擎维度这些外部可观察行为。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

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
  const listeners = [];
  const data = Object.assign({}, initial);
  return {
    onChanged: { addListener: (fn) => listeners.push(fn) },
    get: async (defaults) => Object.assign({}, defaults, data),
    fire: (changes) => listeners.forEach((fn) => fn(changes, 'sync'))
  };
}

/** 记录每次写入的引擎描述；读走内存，getPersisted 永远未命中 */
function createFakeCache() {
  const memory = new Map();
  const writes = [];
  const keyOf = (text, lang, engine) => JSON.stringify([lang, engine, text]);
  return {
    writes,
    fake: {
      KEY_VERSION: 'v2',
      cacheKey: keyOf,
      get(text, lang, engine) {
        return memory.get(keyOf(text, lang, engine));
      },
      getPersisted: async () => undefined,
      set(text, lang, engine, value, options) {
        writes.push({ text, lang, engine, value, options });
        memory.set(keyOf(text, lang, engine), value);
      },
      clear() {
        memory.clear();
      }
    }
  };
}

const ready = () => new Promise((r) => setTimeout(r, 0));

/** 用户配置：远程模式 + 已配 Key（读出来就是远程） */
const REMOTE_CONFIG = {
  targetLanguage: 'zh-CN',
  translationMode: 'remote',
  apiKey: 'sk-test',
  model: 'deepseek-flash',
  customModel: '',
  apiBaseUrl: 'https://api.deepseek.com/v1'
};

const REMOTE_ENGINE = {
  mode: 'remote',
  model: 'deepseek-flash',
  endpoint: 'https://api.deepseek.com/v1'
};

test('远程无 Key 时按实际生效引擎 local 记账，补上 Key 后不命中本地产物', async () => {
  const { fake, writes } = createFakeCache();
  await withFakeCache(fake, async (CacheContext) => {
    const storage = fakeStorage(Object.assign({}, REMOTE_CONFIG, { apiKey: '' }));
    const ctx = CacheContext.create();
    ctx.bind(storage);
    await ready();

    let fetched = 0;
    await ctx.withCache('hello', async () => { fetched++; return '本地译文'; });
    assert.equal(fetched, 1);
    assert.deepStrictEqual(writes[0].engine, { mode: 'local' },
      '远程偏好但无 Key → 后台实际跑本地，缓存必须记在 local 名下');

    // 用户配好 Key：同一个上下文（storage.onChanged 驱动）立刻改用远程引擎
    storage.fire({ apiKey: { newValue: 'sk-test' } });
    const result = await ctx.withCache('hello', async () => { fetched++; return '远程译文'; });
    assert.equal(result, '远程译文');
    assert.equal(fetched, 2, '恢复配置后不得把本地产物当作远程译文复用');
    assert.deepStrictEqual(writes[1].engine, REMOTE_ENGINE);
  });
});

test('用户偏好本地时按 local 记账（偏好与生效一致）', async () => {
  const { fake, writes } = createFakeCache();
  await withFakeCache(fake, async (CacheContext) => {
    const ctx = CacheContext.create();
    ctx.bind(fakeStorage(Object.assign({}, REMOTE_CONFIG, { translationMode: 'local' })));
    await ready();
    await ctx.withCache('hello', async () => '本地译文');
    assert.deepStrictEqual(writes[0].engine, { mode: 'local' });
  });
});

test('切换模型后旧译文不命中，切回原模型仍命中旧条目', async () => {
  const { fake, writes } = createFakeCache();
  await withFakeCache(fake, async (CacheContext) => {
    const storage = fakeStorage(REMOTE_CONFIG);
    const ctx = CacheContext.create();
    ctx.bind(storage);
    await ready();

    let fetched = 0;
    await ctx.withCache('hello', async () => { fetched++; return 'DeepSeek 译文'; });

    // 换模型 → 键里的模型标识变化 → 未命中并重新请求
    storage.fire({ model: { newValue: 'glm-5.3' } });
    await ctx.withCache('hello', async () => { fetched++; return 'GLM 译文'; });
    assert.equal(fetched, 2);
    assert.equal(writes[1].engine.model, 'glm-5.3');

    // 切回原模型 → 仍命中第一次的条目，不再请求
    storage.fire({ model: { newValue: 'deepseek-flash' } });
    const back = await ctx.withCache('hello', async () => { fetched++; return '不应被调用'; });
    assert.equal(back, 'DeepSeek 译文');
    assert.equal(fetched, 2);
  });
});

test('修改 API 端点后旧译文不命中（端点摘要进键）', async () => {
  const { fake } = createFakeCache();
  await withFakeCache(fake, async (CacheContext) => {
    const storage = fakeStorage(REMOTE_CONFIG);
    const ctx = CacheContext.create();
    ctx.bind(storage);
    await ready();

    let fetched = 0;
    await ctx.withCache('hello', async () => { fetched++; return '官方端点译文'; });

    storage.fire({ apiBaseUrl: { newValue: 'https://proxy.example.com/v1' } });
    const result = await ctx.withCache('hello', async () => { fetched++; return '代理端点译文'; });
    assert.equal(result, '代理端点译文');
    assert.equal(fetched, 2, '换端点后不得命中旧端点译文');
  });
});

test('自定义模型用 customModel 记账', async () => {
  const { fake, writes } = createFakeCache();
  await withFakeCache(fake, async (CacheContext) => {
    const ctx = CacheContext.create();
    ctx.bind(fakeStorage(Object.assign({}, REMOTE_CONFIG, {
      model: 'custom',
      customModel: 'my-llm',
      apiBaseUrl: 'https://proxy.example.com/v1'
    })));
    await ready();
    await ctx.withCache('hello', async () => '自定义模型译文');
    assert.deepStrictEqual(writes[0].engine, {
      mode: 'remote',
      model: 'my-llm',
      endpoint: 'https://proxy.example.com/v1'
    });
  });
});

test('旧模型 ID 与后台一致地读时迁移（避免缓存键用旧 ID、请求用新 ID 的分叉）', async () => {
  const { fake, writes } = createFakeCache();
  await withFakeCache(fake, async (CacheContext) => {
    const ctx = CacheContext.create();
    ctx.bind(fakeStorage(Object.assign({}, REMOTE_CONFIG, { model: 'deepseek-chat' })));
    await ready();
    await ctx.withCache('hello', async () => '译文');
    assert.equal(writes[0].engine.model, 'deepseek-flash', '旧 ID 应迁移成后台实际请求的模型名');
  });
});

// ==================== 执行期降级：按响应里的实际 mode 记账（#72 评审 P1） ====================

test('偏好本地但执行期转远程：产物按响应 mode 记在 remote 名下，不记在 local 键下', async () => {
  const { fake, writes } = createFakeCache();
  await withFakeCache(fake, async (CacheContext) => {
    const storage = fakeStorage(Object.assign({}, REMOTE_CONFIG, { translationMode: 'local' }));
    const ctx = CacheContext.create();
    ctx.bind(storage);
    await ready();

    // PDF/扩展页不可注入 → 后台执行期降级到远程，响应带回 mode:'remote'
    const value = await ctx.withCache('pdf paragraph', async () => ({
      value: '远程译文',
      mode: 'remote'
    }));
    assert.equal(value, '远程译文', 'withCache 仍按原契约返回译文本体（不是包装对象）');
    assert.deepStrictEqual(writes[0].engine, REMOTE_ENGINE,
      '必须按响应里的实际引擎记账，而不是用户偏好推导出的 local');

    // 读路径用同一维度：按实际模式查能命中；按偏好（local）不得读到远程产物
    assert.equal(ctx.getCache('pdf paragraph', { mode: 'remote' }), '远程译文',
      '读路径按实际生效模式查同一把键');
    assert.equal(ctx.getCache('pdf paragraph'), undefined,
      '按偏好推导的 local 维度不得把远程产物当本地译文复用');
  });
});

test('setCache 同样接受显式实际模式：写进 remote 维度', async () => {
  const { fake, writes } = createFakeCache();
  await withFakeCache(fake, async (CacheContext) => {
    const ctx = CacheContext.create();
    ctx.bind(fakeStorage(Object.assign({}, REMOTE_CONFIG, { translationMode: 'local' })));
    await ready();
    ctx.setCache('renewed', '重译结果', { mode: 'remote' });
    assert.deepStrictEqual(writes[0].engine, REMOTE_ENGINE);
    assert.equal(ctx.getCache('renewed', { mode: 'remote' }), '重译结果');
  });
});

test('引擎/预取模块用 config.js 的 TRANSLATION_MODE 常量，不写死模式字面量', () => {
  const files = ['prefetch-policy.js', 'translation-cache.js', 'cache-context.js'];
  files.forEach((file) => {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(src, /TRANSLATION_MODE/, `${file} 必须引用 config.js 的 TRANSLATION_MODE 常量`);
    // 只看代码行（注释/文档里说明 'local'/'remote' 是允许的）
    const code = src.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, /(?:mode|MODE)\s*(?:===|!==|==|!=)\s*'(?:local|remote)'/,
      `${file} 不得用写死的模式字面量比较 mode`);
    assert.doesNotMatch(code, /mode:\s*'(?:local|remote)'/, `${file} 不得写死 mode: 'local'/'remote'`);
  });
});
