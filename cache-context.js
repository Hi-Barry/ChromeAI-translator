/**
 * 缓存上下文模块 — 翻译缓存的唯一读写出口（cache store seam）
 *
 * interface: CacheContext.create() → { bind, getCache, setCache, withCache }
 *   - bind(storageArea)：读取初始「目标语言/翻译模式」并订阅 onChanged（chrome.storage 的
 *     区域对象：sync/local，有 get 方法与 onChanged；浏览器传 chrome.storage.sync，测试注入 fake）
 *   - getCache(text)：内存 LRU 快查（键 = text|targetLanguage|mode，与 set 同源，无读写分叉）
 *   - setCache(text, value)：写入 LRU + IndexedDB（fire-and-forget）
 *   - withCache(text, fetchFn)：LRU → IndexedDB → fetchFn → 回填，查询顺序单点实现
 *
 * 设计说明：缓存键的「当前语言/模式」只取用户配置（storage 订阅），不取执行期的响应
 * 模式——降级是执行细节，读写键永远同源，消除配置/响应分叉导致的缓存碎片化。
 *
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 无 top-level chrome/DOM 依赖（chrome.storage 由调用方经 bind 注入）。
 */

var CacheContext = (function () {
  // 依赖 TranslationCache（LRU + IndexedDB）：浏览器走 importScripts 全局，node 直接 require
  var TranslationCache;
  if (typeof module !== 'undefined' && module.exports) {
    TranslationCache = require('./translation-cache.js').TranslationCache;
  } else {
    TranslationCache = globalThis.TranslationCache;
  }

  function create() {
    var targetLanguage = '';
    var mode = '';
    // 只有在 bind 尚未就绪时才拒绝写入；未调用 bind 的上下文（单测/纯逻辑场景）保持原行为
    var bindPending = false;

    function applyConfig(keys) {
      if (keys.targetLanguage) targetLanguage = keys.targetLanguage;
      if (keys.translationMode) mode = keys.translationMode;
    }

    function handleChanged(changes, areaName) {
      applyConfig({
        targetLanguage: changes.targetLanguage ? changes.targetLanguage.newValue : undefined,
        translationMode: changes.translationMode ? changes.translationMode.newValue : undefined
      });
    }

    function bind(storageArea) {
      if (!storageArea) return;
      storageArea.onChanged.addListener(handleChanged);
      bindPending = true;
      // MV3 下 storage.get 返回 Promise；回调形态由浏览器保证同步转出
      var promise = storageArea.get({ targetLanguage: '', translationMode: '' });
      if (promise && typeof promise.then === 'function') {
        promise.then(function (keys) {
          applyConfig(keys || {});
          bindPending = false;
        }).catch(function () {
          bindPending = false;
        });
      } else {
        bindPending = false;
      }
    }

    function getCache(text) {
      return TranslationCache.get(text, targetLanguage, mode);
    }

    function setCache(text, value) {
      if (value == null || value === '') return;
      // bind 未就绪时不写入：否则会产生 `zh-CN||text` 这类永远无法命中的无效条目
      if (bindPending && (!targetLanguage || !mode)) return;
      TranslationCache.set(text, targetLanguage, mode, value);
    }

    async function withCache(text, fetchFn) {
      var hit = getCache(text);
      if (hit !== undefined) return hit;

      var persisted = await TranslationCache.getPersisted(text, targetLanguage, mode);
      if (persisted !== undefined) {
        setCache(text, persisted);
        return persisted;
      }

      var result = await fetchFn();
      setCache(text, result);
      return result;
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
