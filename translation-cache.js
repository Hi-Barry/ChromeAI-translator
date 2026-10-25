/**
 * 翻译缓存模块 - 划词弹窗与区块翻译共享
 *
 * 键 = `${targetLanguage}|${mode}|${text}`（语言维度防止换语言后命中旧译文）
 * 实现 = 内存 LRU（上限 100，get/set 均提升最近使用）+ IndexedDB 持久化（fire-and-forget 写）
 *
 * 双模式加载：
 *  - 浏览器：top-level var 绑定为全局变量，content script / pdf-viewer <script> 直接引用
 *  - 测试：node require（module.exports 分支，无 indexedDB 时持久化路径自动降级为 no-op）
 * 无 top-level chrome/DOM 依赖。
 */

var TranslationCache = (function () {
  var MAX_SIZE = 100;
  var map = new Map();
  var DB_NAME = 'ChromeAITranslateCache';
  var DB_VERSION = 2;
  var STORE_NAME = 'translations';
  var _db = null;

  function cacheKey(text, targetLanguage, mode) {
    return (targetLanguage || '') + '|' + (mode || '') + '|' + text;
  }

  // 打开超时：另一个标签页持旧连接导致升级被阻塞（onblocked）时，不能永远挂起。
  // 超时/阻塞一律视为“缓存不可用”，让翻译继续走网络（缓存是加速层，不是依赖）。
  var OPEN_TIMEOUT_MS = 1500;

  function openDB() {
    if (_db) return Promise.resolve(_db);
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    return new Promise(function (resolve) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        console.warn('[AI Translator] IndexedDB open timed out, cache disabled for this call');
        resolve(null);
      }, OPEN_TIMEOUT_MS);

      function settle(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }

      try {
        var request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = function (e) {
          var db = e.target.result;
          // v1 的 store 以 sourceText 为键，无法表达语言维度 → 删除重建（缓存可丢弃，无需迁移数据）
          if (db.objectStoreNames.contains(STORE_NAME)) {
            db.deleteObjectStore(STORE_NAME);
          }
          db.createObjectStore(STORE_NAME, { keyPath: 'cacheKey' });
        };
        request.onsuccess = function (e) {
          _db = e.target.result;
          settle(_db);
        };
        request.onerror = function (e) {
          console.warn('[AI Translator] IndexedDB open failed:', e.target.error);
          settle(null);
        };
        request.onblocked = function () {
          console.warn('[AI Translator] IndexedDB upgrade blocked by another tab, degrading to cache miss');
          settle(null);
        };
      } catch (e) {
        settle(null);
      }
    });
  }

  function dbGet(key) {
    return openDB().then(function (db) {
      if (!db) return undefined;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(STORE_NAME, 'readonly');
          var store = tx.objectStore(STORE_NAME);
          var req = store.get(key);
          req.onsuccess = function () {
            resolve(req.result ? req.result.translatedText : undefined);
          };
          req.onerror = function () {
            resolve(undefined);
          };
        } catch (e) {
          resolve(undefined);
        }
      });
    });
  }

  function dbSet(key, translatedText) {
    openDB().then(function (db) {
      if (!db) return;
      var tx = db.transaction(STORE_NAME, 'readwrite');
      var store = tx.objectStore(STORE_NAME);
      store.put({ cacheKey: key, translatedText: translatedText, createdAt: Date.now() });
    }).catch(function (err) {
      console.warn('[AI Translator] IndexedDB write failed:', err);
    });
  }

  function dbClear() {
    openDB().then(function (db) {
      if (!db) return;
      var tx = db.transaction(STORE_NAME, 'readwrite');
      var store = tx.objectStore(STORE_NAME);
      store.clear();
    }).catch(function (err) {
      console.warn('[AI Translator] IndexedDB clear failed:', err);
    });
  }

  /**
   * 同步快路径：内存 LRU 查找（命中提升为最近使用）
   * @returns {string|undefined}
   */
  function get(text, targetLanguage, mode) {
    var key = cacheKey(text, targetLanguage, mode);
    if (!map.has(key)) return undefined;
    var value = map.get(key);
    map.delete(key);
    map.set(key, value);
    return value;
  }

  /**
   * 异步持久化查找：内存未命中时查 IndexedDB（调用方负责用 set 回填）
   * @returns {Promise<string|undefined>}
   */
  function getPersisted(text, targetLanguage, mode) {
    return dbGet(cacheKey(text, targetLanguage, mode));
  }

  /**
   * 写入：内存 LRU（带逐出）+ IndexedDB fire-and-forget
   */
  function set(text, targetLanguage, mode, value) {
    var key = cacheKey(text, targetLanguage, mode);
    if (map.has(key)) {
      map.delete(key);
    }
    if (map.size >= MAX_SIZE) {
      map.delete(map.keys().next().value);
    }
    map.set(key, value);
    dbSet(key, value);
  }

  /**
   * 清空全部缓存（内存 + IndexedDB）
   */
  function clear() {
    map.clear();
    dbClear();
  }

  return {
    MAX_SIZE: MAX_SIZE,
    cacheKey: cacheKey,
    get: get,
    getPersisted: getPersisted,
    set: set,
    clear: clear
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { TranslationCache: TranslationCache };
}
