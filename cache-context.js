/**
 * 缓存上下文模块 — 翻译缓存的唯一读写出口（cache store seam）
 *
 * interface: CacheContext.create() → { bind, getCache, setCache, withCache, forgetInFlight }
 *   - bind(storageArea)：读取初始配置并订阅 onChanged（chrome.storage 的区域对象：
 *     sync/local，有 get 方法与 onChanged；浏览器传 chrome.storage.sync，测试注入 fake）
 *   - getCache(text[, options])：内存 LRU 快查（键由 TranslationCache.cacheKey 单点构造）；
 *     options.mode = 本次操作的实际生效模式（缺省按配置推导）
 *   - setCache(text, value, options)：写入 LRU + 持久层；options.memoryOnly = 预取产物只进内存；
 *     options.mode = 响应里返回的实际生效模式（执行期降级时不能记在偏好模式下）
 *   - withCache(text, fetchFn, options)：LRU → 持久层 → fetchFn → 回填，查询顺序单点实现；
 *     同键并发共享在途 Promise；options.memoryOnly = 结果只进内存，被真实请求命中共用后提升落盘
 *     fetchFn 可 resolve 为 { value, mode }：mode 是本次请求实际生效的引擎，回填按它记账
 *   - forgetInFlight(text[, options])：作废「登记了但还没发车」的在途条目（排队中的预取被取消）。
 *     不同步作废的话，用户随后对同一段文本的真实请求会接续这条注定被取消的 Promise，
 *     只拿到 cancelled 而静默失败；已有真实请求接续（persist）的条目不在此列。
 *
 * 设计说明（#73「缓存键换代与在途去重」）：
 *  缓存键按**实际生效引擎**记账，不再记用户偏好模式：
 *   - 生效模式由与后台同一个纯函数解析（config.js 的 getEffectiveMode：远程无 Key → 本地），
 *     读路径与写路径取同一份维度快照后各自构造键，不存在「读用偏好、写用响应」的键分叉。
 *     这样本地降级产物记在 local 名下，配好 Key 后换成远程键，自然不会互相命中。
 *   - 远程引擎标识 = 模型（custom 时取 customModel，旧 ID 与后台 loadConfig 一样先迁移）
 *     + 端点摘要；换模型/换端点后旧译文不得命中（#72 用户故事 18）。
 *   - 执行期二次降级——用户偏好本地、但页面不可注入且配了 Key 时后台改走远程——产物必须
 *     记在 **remote** 名下：调用方把响应里的实际 mode 显式传进来（withCache 的 { value, mode }
 *     或 setCache 的 options.mode），读路径用同一维度（options.mode），PDF 等不可注入场景
 *     因此不会把远程产物当成 local 译文复用。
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
  function modeConstants() {
    var mod = configModule();
    return (mod && mod.TRANSLATION_MODE) || { LOCAL: 'local', REMOTE: 'remote' };
  }

  function effectiveMode() {
    var mod = configModule();
    var resolve = mod && mod.getEffectiveMode;
    if (typeof resolve === 'function') {
      return resolve({ translationMode: config.translationMode, apiKey: config.apiKey });
    }
    // config.js 尚未加载时的兜底：与 getEffectiveMode 同一规则（仅此一处降级）
    var MODE = modeConstants();
    if (config.translationMode === MODE.LOCAL) return MODE.LOCAL;
    return config.apiKey && String(config.apiKey).trim() ? MODE.REMOTE : MODE.LOCAL;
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
      var MODE = modeConstants();
      if (effectiveMode() === MODE.LOCAL) return { mode: MODE.LOCAL };
      var remote = remoteModel();
      return { mode: MODE.REMOTE, model: remote.model, endpoint: remote.endpoint };
    }

    /**
     * 指定模式的引擎描述；mode 缺省/未知时按配置推导。
     * 显式模式用于「响应里带回的实际生效引擎」——偏好本地但执行期转远程时必须记 remote。
     */
    function engineForMode(mode) {
      var MODE = modeConstants();
      if (mode === MODE.LOCAL) return { mode: MODE.LOCAL };
      if (mode === MODE.REMOTE) {
        var remote = remoteModel();
        return { mode: MODE.REMOTE, model: remote.model, endpoint: remote.endpoint };
      }
      return currentEngine();
    }

    /** 一次缓存操作内固定的维度快照：避免中途配置变化导致读/写用不同键 */
    function snapshot(mode) {
      return { targetLanguage: config.targetLanguage, engine: engineForMode(mode) };
    }

    function getCache(text, options) {
      // 维度还没就绪：宁可不命中，也不能拿别的模型/别种引擎的旧译文充数
      if (bindPending) return undefined;
      var dims = snapshot(options && options.mode);
      return TranslationCache.get(text, dims.targetLanguage, dims.engine);
    }

    /**
     * @param {Object} [options] { memoryOnly: true, mode: 'local'|'remote' }
     *        memoryOnly = 预取产物只进内存、不落盘；mode = 响应里的实际生效模式
     */
    function setCache(text, value, options) {
      if (value == null || value === '') return;
      // bind 未就绪时不写入：否则会拿默认维度产出永远无法命中的无效条目
      if (bindPending) return;
      var dims = snapshot(options && options.mode);
      TranslationCache.set(text, dims.targetLanguage, dims.engine, value, options);
    }

    /**
     * fetchFn 的返回值可以是 { value, mode }：mode 是本次请求实际生效的引擎。
     * 其余形状（字符串）保持原契约，按调用方给的维度记账。
     */
    function unwrapResult(result) {
      if (result && typeof result === 'object' &&
          typeof result.value === 'string' && typeof result.mode === 'string') {
        return result;
      }
      return { value: result, mode: '' };
    }

    /** LRU → 持久层 → fetchFn → 回填：查询顺序单点实现（一次调用固定维度） */
    async function fill(text, dims, fetchFn, shouldPersist) {
      var persisted = await TranslationCache.getPersisted(text, dims.targetLanguage, dims.engine);
      if (persisted !== undefined) {
        TranslationCache.set(text, dims.targetLanguage, dims.engine, persisted);
        return persisted;
      }

      var payload = unwrapResult(await fetchFn());
      if (payload.value != null && payload.value !== '') {
        // 响应带回实际模式：按它记账（执行期降级时不能记在偏好模式名下）
        var writeDims = payload.mode
          ? { targetLanguage: dims.targetLanguage, engine: engineForMode(payload.mode) }
          : dims;
        TranslationCache.set(text, writeDims.targetLanguage, writeDims.engine, payload.value,
          shouldPersist() ? undefined : { memoryOnly: true });
      }
      return payload.value;
    }

    /**
     * 缓存感知取数。同键并发共享同一个在途 Promise（成功/失败都移除，
     * 否则失败过的键会永久挂住、预取与真实点击会各发一次请求）。
     *
     * @param {Object} [options] { memoryOnly: true, mode: 'local'|'remote' } ——
     *        memoryOnly：本次结果只进内存（预取）；若真实请求此时加入同一条在途 Promise，
     *        结果会被提升为正式条目落盘。mode：已知道的实际生效模式（读/写同维度）。
     */
    function withCache(text, fetchFn, options) {
      var memoryOnly = !!(options && options.memoryOnly);
      if (bindPending) {
        // 维度未就绪：不读缓存（可能拿到别的模型/引擎的旧译文），但取到结果后照常回填——
        // 慢一点的 storage 读取不该让这次翻译永远不进缓存（冷启动窗口）
        return Promise.resolve().then(fetchFn).then(function (result) {
          var payload = unwrapResult(result);
          var writeOptions = { memoryOnly: memoryOnly };
          if (payload.mode) writeOptions.mode = payload.mode;
          else if (options && options.mode) writeOptions.mode = options.mode;
          setCache(text, payload.value, writeOptions);
          return payload.value;
        });
      }

      // 一次调用固定维度：查/回填与去重都基于同一把键
      var dims = snapshot(options && options.mode);
      var key = TranslationCache.cacheKey(text, dims.targetLanguage, dims.engine);

      // 预取读不提升落盘：只有用户真实读取（memoryOnly=false）才允许把预取产物转为正式条目
      var hit = TranslationCache.get(text, dims.targetLanguage, dims.engine, { promote: !memoryOnly });
      if (hit !== undefined) return Promise.resolve(hit);

      var pending = inFlight.get(key);
      if (pending) {
        // 用户真实请求加入了预取的在途 Promise：结果一可用就提升为正式条目（fill 内判定）
        if (!memoryOnly) pending.persist = true;
        return pending.promise;
      }

      // 同步登记在途 Promise：调用方连续两次同步发起时必须看到同一条
      var entry = { persist: !memoryOnly, promise: null };
      var task = fill(text, dims, fetchFn, function () { return entry.persist; });
      // 只移除自己那一条：条目可能已被 forgetInFlight 作废、同键的真实请求又登记了新的一条，
      // 迟到的结算不得把别人登记的在途 Promise 删掉（否则并发请求会重复外发）。
      var tracked = task.then(function (value) {
        if (inFlight.get(key) === entry) inFlight.delete(key);
        return value;
      }, function (err) {
        if (inFlight.get(key) === entry) inFlight.delete(key);
        throw err;
      });
      entry.promise = tracked;
      inFlight.set(key, entry);
      return tracked;
    }

    /**
     * 作废一条「已登记但还没发车」的在途条目。
     *
     * 使用场景：预取在限流器队列里排队时被取消（新的选中/退出选段模式/翻页）。
     * 取消只改调用方的本地状态，不会真的发车；但 withCache 在**排队时**就登记了在途 Promise。
     * 不作废的话，用户随后对同一段文本的真实请求会命中这条条目、把 persist 置为 true 接续它，
     * 等队列轮到时任务按取消标志抛 cancelled → 真实请求被静默拒绝（弹窗停在进行中直到看门狗）。
     *
     * 只作废纯预取的条目：已有真实请求接续（persist=true）的那条必须留给真实请求。
     *
     * @param {string} text 原文
     * @param {Object} [options] { mode } 与 withCache/setCache 同一个维度入口
     * @returns {boolean} 是否作废了一条条目
     */
    function forgetInFlight(text, options) {
      if (bindPending) return false;
      var dims = snapshot(options && options.mode);
      var key = TranslationCache.cacheKey(text, dims.targetLanguage, dims.engine);
      var entry = inFlight.get(key);
      if (!entry || entry.persist) return false;
      inFlight.delete(key);
      return true;
    }

    return {
      bind: bind,
      getCache: getCache,
      setCache: setCache,
      withCache: withCache,
      forgetInFlight: forgetInFlight
    };
  }

  return { create: create };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { CacheContext: CacheContext };
}
