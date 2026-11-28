/**
 * 翻译缓存模块 - 划词弹窗与区块翻译共享
 *
 * 键 = `${targetLanguage}|${mode}|${text}`（语言维度防止换语言后命中旧译文）
 * 实现 = 内存 LRU（上限 100，get/set 均提升最近使用）
 *        + 持久层：扩展存储 chrome.storage.local（跨站/跨会话共享，不落页面域）；
 *          node 测试等无扩展存储的环境回落到 IndexedDB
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

  // ==================== 持久层后端 ====================
  // 内容脚本里 chrome.storage.local 可用：译文绝不写进被访问网站的 origin。
  // node 测试 / 无扩展存储环境回落到 IndexedDB（保持既有测试与降级行为）。
  var PERSIST_LIMIT = 800;
  var WRITE_DEBOUNCE_MS = 500;
  var storageKey = (typeof CACHE_STORAGE_KEY === 'string' && CACHE_STORAGE_KEY) || 'translation_cache_v1';
  var mirror = null;        // { cacheKey: value }
  var writeTimer = null;
  var watchedArea = null;

  function extensionStorage() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return null;
    return chrome.storage.local;
  }

  var legacyCleanupDone = false;

  // 旧版本把译文写进被访问网站的 origin（ChromeAITranslateCache）。
  // 迁移到扩展存储后，顺手把残留库删掉（每个页面一次，失败忽略）。
  function cleanupLegacyDb() {
    if (legacyCleanupDone) return;
    legacyCleanupDone = true;
    if (typeof indexedDB === 'undefined' || !indexedDB.deleteDatabase) return;
    try {
      indexedDB.deleteDatabase(DB_NAME);
    } catch (e) {
      /* 删除失败不影响主流程 */
    }
  }

  function loadMirror() {
    if (mirror) return Promise.resolve(mirror);
    var area = extensionStorage();
    if (!area) return Promise.resolve(null);
    cleanupLegacyDb();
    return area.get(storageKey).then(function (res) {
      mirror = (res && res[storageKey]) || {};
      return mirror;
    }).catch(function () {
      mirror = {};
      return mirror;
    });
  }

  function pruneMirror() {
    var keys = Object.keys(mirror);
    if (keys.length <= PERSIST_LIMIT) return;
    // 对象键顺序即插入顺序：淘汰最旧的（超出部分）
    var excess = keys.length - PERSIST_LIMIT;
    for (var i = 0; i < excess; i++) delete mirror[keys[i]];
  }

  function scheduleWrite() {
    var area = extensionStorage();
    if (!area) return;
    if (writeTimer !== null) clearTimeout(writeTimer);
    writeTimer = setTimeout(function () {
      writeTimer = null;
      if (!mirror) return;
      pruneMirror();
      var payload = {};
      payload[storageKey] = mirror;
      // 写失败不影响翻译：缓存是加速层
      area.set(payload).catch(function () {});
    }, WRITE_DEBOUNCE_MS);
  }

  // 外部（如设置页“清除缓存”）删除/替换存储键时，所有标签页立即失效
  function watchStorage() {
    var area = extensionStorage();
    if (!area || !chrome.storage.onChanged || watchedArea === area) return;
    watchedArea = area;
    chrome.storage.onChanged.addListener(function (changes, areaName) {
      if (areaName !== 'local' || !changes || !changes[storageKey]) return;
      var next = changes[storageKey].newValue;
      // 自己的防抖回写也会触发 onChanged：内容与当前 mirror 一致时是回声，
      // 不能清 LRU（否则每写一条缓存就把整个内存层清空）
      if (next && mirror && JSON.stringify(next) === JSON.stringify(mirror)) return;
      mirror = next && typeof next === 'object' ? next : {};
      map.clear();
    });
  }

  function storageGet(key) {
    return loadMirror().then(function (m) {
      if (!m) return undefined;
      var value = m[key];
      return typeof value === 'string' ? value : undefined;
    });
  }

  function storageSet(key, value) {
    return loadMirror().then(function (m) {
      if (!m) return;
      delete m[key];
      m[key] = value;
      scheduleWrite();
    });
  }

  function storageClear() {
    mirror = {};
    var area = extensionStorage();
    if (!area) return;
    var payload = {};
    payload[storageKey] = {};
    area.set(payload).catch(function () {});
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
    var key = cacheKey(text, targetLanguage, mode);
    if (extensionStorage()) {
      watchStorage();
      return storageGet(key);
    }
    return dbGet(key);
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
    if (extensionStorage()) {
      watchStorage();
      storageSet(key, value);
    } else {
      dbSet(key, value);
    }
  }

  /**
   * 清空全部缓存（内存 + IndexedDB）
   */
  function clear() {
    map.clear();
    if (extensionStorage()) {
      watchStorage();
      storageClear();
    } else {
      dbClear();
    }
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
