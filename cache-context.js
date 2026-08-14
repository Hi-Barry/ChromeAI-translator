/**
 * 缓存上下文模块 — 翻译缓存的唯一读写出口（cache store seam）
 *
 * interface: CacheContext.create(storage) → { bind, getCache, setCache, withCache }
 *   - storage：chrome.storage 形状（get 返回 Promise、onChanged.addListener），测试注入 fake — cache store seam
 *   - bind(storage)：读取初始「目标语言/翻译模式」并订阅 onChanged，内部状态单点维护
 *   - getCache(text)：内存 LRU 快查（键 = text|targetLanguage|mode，与 set 同源，无读写分叉）
 *   - setCache(text, value)：写入 LRU + IndexedDB（fire-and-forget）
 *   - withCache(text, fetchFn)：LRU → IndexedDB → fetchFn → 回填，查询顺序单点实现
 *
 * 设计说明：缓存键的「当前语言/模式」只取用户配置（storage 订阅），不取执行期的响应
 * 模式——降级是执行细节，读写键永远同源，消除配置/响应分叉导致的缓存碎片化。
 *
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 无 top-level chrome/DOM 依赖（chrome.storage 由调用方经 create 注入）。
 */

var CacheContext = (function () {
  // 依赖 TranslationCache（LRU + IndexedDB）：浏览器走 importScripts 全局，node 直接 require
  var TranslationCache;
  if (typeof module !== 'undefined' && module.exports) {
    TranslationCache = require('./translation-cache.js').TranslationCache;
  } else {
    TranslationCache = globalThis.TranslationCache;
  }

  function create(storage) {
    var targetLanguage = '';
    var mode = '';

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
      // MV3 下 storage.get 返回 Promise；回调形态由浏览器保证同步转出
      var promise = storageArea.get({ targetLanguage: '', translationMode: '' });
      if (promise && typeof promise.then === 'function') {
        promise.then(applyConfig);
      }
    }

    function getCache(text) {
      return TranslationCache.get(text, targetLanguage, mode);
    }

    function setCache(text, value) {
      if (value == null || value === '') return;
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
