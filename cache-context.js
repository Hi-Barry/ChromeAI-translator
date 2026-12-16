/**
 * 缓存上下文模块 — 翻译缓存的唯一读写出口（cache store seam）
 *
 * interface: CacheContext.create() → { bind, getCache, setCache, withCache }
 *   - bind(storageArea)：读取初始配置并订阅 onChanged（chrome.storage 的区域对象：
 *     sync/local，有 get 方法与 onChanged；浏览器传 chrome.storage.sync，测试注入 fake）
 *   - getCache(text)：内存 LRU 快查（键由 TranslationCache.cacheKey 单点构造）
 *   - setCache(text, value, options)：写入 LRU + 持久层；options.memoryOnly = 预取产物只进内存
 *   - withCache(text, fetchFn, options)：LRU → 持久层 → fetchFn → 回填，查询顺序单点实现；
 *     同键并发共享在途 Promise；options.memoryOnly = 结果只进内存，被真实请求命中共用后提升落盘
 *
 * 设计说明（#73「缓存键换代与在途去重」）：
 *  缓存键按**实际生效引擎**记账，不再记用户偏好模式：
 *   - 生效模式由与后台同一个纯函数解析（config.js 的 getEffectiveMode：远程无 Key → 本地），
 *     读路径与写路径取同一份维度快照后各自构造键，不存在「读用偏好、写用响应」的键分叉。
 *     这样本地降级产物记在 local 名下，配好 Key 后换成远程键，自然不会互相命中。
 *   - 远程引擎标识 = 模型（custom 时取 customModel，旧 ID 与后台 loadConfig 一样先迁移）
 *     + 端点摘要；换模型/换端点后旧译文不得命中（#72 用户故事 18）。
 *   - 取舍：后台还有一处执行期二次降级——用户偏好本地、但页面不可注入且配了 Key 时改走远程。
 *     要按响应模式记账，调用方必须把 response.mode 传回缓存上下文，而调用方（content.js）
 *     属于别的票；本票选择「读路径也按生效模式解析」这一侧，代价是该极端场景下的远程产物
 *     会记在 local 键下（只是归属不精确，绝不会被当成远程译文复用），收益是读/写永远同源、
 *     不产生永不可命中的条目。
 *
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 无 top-level chrome/DOM 依赖（chrome.storage 由调用方经 bind 注入）。
 */

var CacheContext = (function () {
  // 依赖 TranslationCache（LRU + 持久层）：浏览器走全局，node 直接 require
  var TranslationCache;
  if (typeof module !== 'undefined' && module.exports) {
    TranslationCache = require('./translation-cache.js').TranslationCache;
  } else {
    TranslationCache = globalThis.TranslationCache;
  }

  // 配置规则与后台同源：生效模式 / 旧模型迁移 / 默认值都取 config.js（唯一出处）
  function configModule() {
    if (typeof module !== 'undefined' && module.exports) return require('./config.js');
    // 浏览器：config.js 把 DEFAULT_CONFIG / getEffectiveMode / migrateModelConfig 挂到 window
    return globalThis;
  }

  // 参与「引擎维度」的配置键。缓存键只由这些键 + 原文 + 目标语言决定。
  var ENGINE_KEYS = ['targetLanguage', 'translationMode', 'apiKey', 'model', 'customModel', 'apiBaseUrl'];

  function create() {
    var fallback = null;   // DEFAULT_CONFIG 里的引擎维度默认值（存储缺键/删键时回落）
    var config = null;     // 当前订阅到的引擎维度（storage.sync 的值，bind 完成前用默认值）
    var bindPending = false;
    // 同键在途 Promise：并发调用共享一次取数（预取与随后的真实点击不会各发一次请求）
    var inFlight = new Map();
    // 哪些在途键是预取（结果仅内存）：真实请求加入时据此提升落盘
    var memoryOnlyInFlight = new Set();

    function fallbackValues() {
      if (fallback) return fallback;
      var mod = configModule();
      var defaults = (mod && mod.DEFAULT_CONFIG) || {};
      fallback = {};
      ENGINE_KEYS.forEach(function (key) {
        fallback[key] = typeof defaults[key] === 'string' ? defaults[key] : '';
      });
      return fallback;
    }

    config = fallbackValues();

    function applyValues(values) {
      if (!values) return;
      ENGINE_KEYS.forEach(function (key) {
        if (values[key] !== undefined && values[key] !== null) config[key] = values[key];
      });
    }

    function applyChanges(changes) {
      if (!changes) return;
      var defaults = fallbackValues();
      ENGINE_KEYS.forEach(function (key) {
        var change = changes[key];
        if (!change) return;
        config[key] = change.newValue === undefined ? defaults[key] : change.newValue;
      });
    }

    function handleChanged(changes) {
      applyChanges(changes);
    }

    function bind(storageArea) {
      if (!storageArea) return;
      storageArea.onChanged.addListener(handleChanged);
      bindPending = true;
      // MV3 下 storage.get 返回 Promise；回调形态由浏览器保证同步转出
      var promise = storageArea.get(fallbackValues());
      if (promise && typeof promise.then === 'function') {
        promise.then(function (keys) {
          applyValues(keys || {});
          bindPending = false;
        }).catch(function () {
          bindPending = false;
        });
      } else {
        bindPending = false;
      }
    }

    /**
     * 实际生效模式：远程但没配 Key 时后台实际跑本地，缓存也必须记在本地名下。
     * 规则单点来自 config.js 的 getEffectiveMode（与 background 完全同源）。
     */
    function effectiveMode() {
      var mod = configModule();
      var resolve = mod && mod.getEffectiveMode;
      if (typeof resolve === 'function') {
        return resolve({ translationMode: config.translationMode, apiKey: config.apiKey });
      }
      // config.js 尚未加载时的兜底：与 getEffectiveMode 同一规则（仅此一处降级）
      if (config.translationMode === 'local') return 'local';
      return config.apiKey && String(config.apiKey).trim() ? 'remote' : 'local';
    }

    /**
     * 远程引擎的模型标识：旧模型 ID 先按后台同一规则迁移，再处理「自定义模型」
     */
    function remoteModel() {
      var mod = configModule();
      var migrate = mod && mod.migrateModelConfig;
      var state = {
        model: config.model,
        customModel: config.customModel,
        apiBaseUrl: config.apiBaseUrl
      };
      var migrated = typeof migrate === 'function' ? migrate(state) : state;
      var model = migrated.model === 'custom' ? migrated.customModel : migrated.model;
      return { model: model || '', endpoint: migrated.apiBaseUrl || '' };
    }

    /**
     * 当前生效引擎描述（读/写/去重共用同一构造）
     * @returns {{mode: string, model?: string, endpoint?: string}}
     */
    function currentEngine() {
      if (effectiveMode() === 'local') return { mode: 'local' };
      var remote = remoteModel();
      return { mode: 'remote', model: remote.model, endpoint: remote.endpoint };
    }

    /** 一次缓存操作内固定的维度快照：避免中途配置变化导致读/写用不同键 */
    function snapshot() {
      return { targetLanguage: config.targetLanguage, engine: currentEngine() };
    }

    function getCache(text) {
      // 维度还没就绪：宁可不命中，也不能拿别的模型/别种引擎的旧译文充数
      if (bindPending) return undefined;
      var dims = snapshot();
      return TranslationCache.get(text, dims.targetLanguage, dims.engine);
    }

    /**
     * @param {Object} [options] { memoryOnly: true } —— 预取产物只进内存、不落盘
     */
    function setCache(text, value, options) {
      if (value == null || value === '') return;
      // bind 未就绪时不写入：否则会拿默认维度产出永远无法命中的无效条目
      if (bindPending) return;
      var dims = snapshot();
      TranslationCache.set(text, dims.targetLanguage, dims.engine, value, options);
    }

    /** LRU → 持久层 → fetchFn → 回填：查询顺序单点实现（一次调用固定维度） */
    async function fill(text, dims, fetchFn, memoryOnly) {
      var persisted = await TranslationCache.getPersisted(text, dims.targetLanguage, dims.engine);
      if (persisted !== undefined) {
        TranslationCache.set(text, dims.targetLanguage, dims.engine, persisted);
        return persisted;
      }

      var result = await fetchFn();
      if (result != null && result !== '') {
        TranslationCache.set(text, dims.targetLanguage, dims.engine, result,
          memoryOnly ? { memoryOnly: true } : undefined);
      }
      return result;
    }

    /**
     * 缓存感知取数。同键并发共享同一个在途 Promise（成功/失败都移除，
     * 否则失败过的键会永久挂住、预取与真实点击会各发一次请求）。
     *
     * @param {Object} [options] { memoryOnly: true } —— 本次结果只进内存（预取）。
     *        若真实请求此时加入同一条在途 Promise，结果会被提升为正式条目落盘。
     */
    function withCache(text, fetchFn, options) {
      var memoryOnly = !!(options && options.memoryOnly);
      if (bindPending) {
        // 维度未就绪：不读缓存（可能拿到别的模型/引擎的旧译文），但取到结果后照常回填——
        // 慢一点的 storage 读取不该让这次翻译永远不进缓存（冷启动窗口）
        return Promise.resolve().then(fetchFn).then(function (value) {
          setCache(text, value, options);
          return value;
        });
      }

      // 一次调用固定维度：查/回填与去重都基于同一把键
      var dims = snapshot();
      var key = TranslationCache.cacheKey(text, dims.targetLanguage, dims.engine);

      var hit = TranslationCache.get(text, dims.targetLanguage, dims.engine);
      if (hit !== undefined) return Promise.resolve(hit);

      var pending = inFlight.get(key);
      if (pending) {
        // 用户真实请求加入了预取的在途 Promise：结果一可用就提升为正式条目
        if (!memoryOnly && memoryOnlyInFlight.has(key)) promote(pending, text, dims);
        return pending;
      }

      // 同步登记在途 Promise：调用方连续两次同步发起时必须看到同一条
      var task = fill(text, dims, fetchFn, memoryOnly);
      if (memoryOnly) memoryOnlyInFlight.add(key);
      var tracked = task.then(function (value) {
        inFlight.delete(key);
        memoryOnlyInFlight.delete(key);
        return value;
      }, function (err) {
        inFlight.delete(key);
        memoryOnlyInFlight.delete(key);
        throw err;
      });
      inFlight.set(key, tracked);
      return tracked;
    }

    /** 把在途结果落盘为正式条目（失败静默：错误由各调用方自己处理） */
    function promote(promise, text, dims) {
      promise.then(function (value) {
        if (value == null || value === '') return;
        TranslationCache.set(text, dims.targetLanguage, dims.engine, value);
      }).catch(function () { /* 取数失败不在这里提示 */ });
    }

    return {
      bind: bind,
      getCache: getCache,
      setCache: setCache,
      withCache: withCache
    };
  }

  return { create: create };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { CacheContext: CacheContext };
}
