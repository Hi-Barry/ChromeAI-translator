/**
 * 翻译缓存模块 - 划词弹窗与区块翻译共享
 *
 * 键 = `${KEY_VERSION}|${targetLanguage}|${engineId}|${text}`
 *
 * engineId 是「实际产出这条译文的引擎」标识：
 *  - 本地：'local'（模型/端点维度无意义，换模型不该让本地产物失效）
 *  - 远程：'remote:<模型>:<端点摘要>'（换模型/换端点后旧译文不得命中）
 * 版本号保证换代后旧条目自然失效（不做迁移）；端点只留摘要，键长度可控。
 *
 * 实现 = 内存 LRU（上限 100，get/set 均提升最近使用）
 *        + 持久层：扩展存储 chrome.storage.local（跨站/跨会话共享，不落页面域）；
 *          node 测试等无扩展存储的环境回落到 IndexedDB
 *        预取（options.memoryOnly）只进 LRU、不写持久层；被真实命中时提升为正式条目落盘。
 *        持久层镜像有两条不变量：① 读盘失败时不回写空镜像（否则整份 area.set 会冲掉
 *        已存的至多 800 条）；② clear()/外部删键会推进镜像代数，迟到的读盘快照作废
 *        （否则旧快照会用清缓存之前的条目覆盖新状态，之后任意写入把它们重新落盘）。
 *
 * 双模式加载：
 *  - 浏览器：top-level var 绑定为全局变量，content script / pdf-viewer <script> 直接引用
 *  - 测试：node require（module.exports 分支，无 indexedDB 时持久化路径自动降级为 no-op）
 * 无 top-level chrome/DOM 依赖。
 */

var TranslationCache = (function () {
  // 模式常量单点来自 config.js（浏览器 window.TRANSLATION_MODE / node require）
  var configModule;
  if (typeof module !== 'undefined' && module.exports) {
    configModule = require('./config.js');
  } else {
    configModule = globalThis;
  }
  var TRANSLATION_MODE = configModule.TRANSLATION_MODE || { LOCAL: 'local', REMOTE: 'remote' };
  var MAX_SIZE = 100;
  var map = new Map();
  // 仅内存条目的键集合：预取产物不落盘，命中时提升（写入持久层并移出本集合）
  var memoryOnlyKeys = new Set();
  // 缓存键格式版本：升级即让旧条目全部失效（键里出现旧前缀，自然不命中）
  var KEY_VERSION = 'v2';
  var DB_NAME = 'ChromeAITranslateCache';
  var DB_VERSION = 2;
  var STORE_NAME = 'translations';
  var _db = null;

  /**
   * 引擎描述归一：接受对象 { mode, model, endpoint }，也兼容只传模式字符串
   * @returns {{mode: string, model: string, endpoint: string}}
   */
  function normalizeEngine(engine) {
    if (engine && typeof engine === 'object') {
      return {
        mode: engine.mode || '',
        model: engine.model || '',
        endpoint: engine.endpoint || ''
      };
    }
    return { mode: engine || '', model: '', endpoint: '' };
  }

  /**
   * 端点归一：去首尾空白与尾斜杠；只有 scheme/host 转小写（路径大小写可能有意义）
   */
  function normalizeEndpoint(url) {
    var s = String(url || '').trim();
    if (!s) return '';
    s = s.replace(/\/+$/, '');
    var m = s.match(/^([a-z]+:\/\/)([^\/]*)([\s\S]*)$/i);
    if (m) s = m[1].toLowerCase() + m[2].toLowerCase() + m[3];
    return s;
  }

  /**
   * 端点摘要：FNV-1a 32 位 → base36 短串。
   * 只用于区分端点（不是安全哈希）；键里放摘要而不是整条 URL，避免持久层键过长。
   */
  function endpointDigest(url) {
    var s = normalizeEndpoint(url);
    if (!s) return '';
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(36);
  }

  function engineId(engine) {
    var e = normalizeEngine(engine);
    if (e.mode === TRANSLATION_MODE.REMOTE) {
      return 'remote:' + e.model + ':' + endpointDigest(e.endpoint);
    }
    return e.mode || '';
  }

  function cacheKey(text, targetLanguage, engine) {
    return KEY_VERSION + '|' + (targetLanguage || '') + '|' + engineId(engine) + '|' + text;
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
  // 存储键沿用 config.js 的 CACHE_STORAGE_KEY（不跟着键格式版本改名：
  // 旧条目留在原处，靠插入顺序淘汰自然清理，设置页「清除缓存」也能一次清干净）
  var storageKey = (typeof CACHE_STORAGE_KEY === 'string' && CACHE_STORAGE_KEY) || 'translation_cache_v1';
  var mirror = null;        // { cacheKey: value }
  var mirrorLoading = null; // 首次加载的同一个 Promise（并发写入必须落到同一个镜像）
  // 镜像是否可信：只有读盘成功、或我们自己确定了持久层内容（clear / 外部改动广播）后才为 true。
  // 读盘失败时持久层内容未知，此时整份回写会把已存的条目冲成空表。
  var mirrorLoaded = false;
  // 镜像代数：clear()/外部删键推进它。读盘在途的旧快照据此作废，不得覆盖新状态。
  var mirrorEpoch = 0;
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
    // 首次加载期间的并发写入共用同一份镜像：否则每条写入各建一个 {key: value}，
    // 后完成的覆盖先完成的，持久层会丢条目（批量翻译时一次丢几百条）。
    if (mirrorLoading) return mirrorLoading;
    var area = extensionStorage();
    if (!area) return Promise.resolve(null);
    cleanupLegacyDb();
    var epoch = mirrorEpoch;
    mirrorLoading = area.get(storageKey).then(function (res) {
      mirrorLoading = null;
      // 读盘期间 clear()/外部删键已经换过状态：旧快照整体作废（其中的键不得复活）
      if (epoch !== mirrorEpoch) return mirror;
      mirror = (res && res[storageKey]) || {};
      mirrorLoaded = true;
      return mirror;
    }).catch(function () {
      mirrorLoading = null;
      if (epoch !== mirrorEpoch) return mirror;
      // 读盘失败：持久层内容未知。保留空对象让内存层继续工作（未命中就重新请求），
      // 但 mirrorLoaded 保持 false，写路径因此跳过整份回写，已存条目不会被冲掉；
      // clear() 或外部改动广播会重新确定持久层内容，届时恢复回写。
      mirror = {};
      mirrorLoaded = false;
      return mirror;
    });
    return mirrorLoading;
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
    // 镜像不可信（读盘失败）时不得整份回写：payload 是整张表，写出去等于把持久层清空
    if (!mirrorLoaded) return;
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
      // 外部（别的标签页/设置页）改写了持久层：在途的读盘结果作废，不能再用旧快照盖回来
      mirrorEpoch++;
      mirror = next && typeof next === 'object' ? next : {};
      mirrorLoaded = true; // 广播带来的是持久层的真实内容，镜像由此可信
      map.clear();
      memoryOnlyKeys.clear();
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
    // 持久层马上被我们整份写成空表：镜像内容由此确定，后续写入可以继续回写
    mirrorEpoch++;
    mirror = {};
    mirrorLoaded = true;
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
   * 同步快路径：内存 LRU 查找（命中提升为最近使用）。
   * 预取条目（memoryOnly）只有在**用户真实读取**（或被点击接管的读取）命中时才提升为
   * 正式条目落盘：预取之间的重复读（options.promote === false）一律不落盘，否则
   * 「再次进入选段模式重取同一批块」会把用户从未点击的结果写进持久层。
   * @param {{promote?: boolean}} [options] promote=false：本次是预取读，不得提升落盘
   * @returns {string|undefined}
   */
  function get(text, targetLanguage, engine, options) {
    var key = cacheKey(text, targetLanguage, engine);
    if (!map.has(key)) return undefined;
    var value = map.get(key);
    map.delete(key);
    map.set(key, value);
    var promote = !(options && options.promote === false);
    if (promote && memoryOnlyKeys.has(key)) {
      memoryOnlyKeys.delete(key);
      persist(key, value);
    }
    return value;
  }

  /**
   * 异步持久化查找：内存未命中时查 IndexedDB（调用方负责用 set 回填）
   * @returns {Promise<string|undefined>}
   */
  function getPersisted(text, targetLanguage, engine) {
    var key = cacheKey(text, targetLanguage, engine);
    if (extensionStorage()) {
      watchStorage();
      return storageGet(key);
    }
    return dbGet(key);
  }

  /**
   * 写入内存 LRU（带逐出）；被逐出的条目同时清掉「仅内存」标记
   */
  function remember(key, value) {
    if (map.has(key)) {
      map.delete(key);
    }
    if (map.size >= MAX_SIZE) {
      var evicted = map.keys().next().value;
      map.delete(evicted);
      memoryOnlyKeys.delete(evicted);
    }
    map.set(key, value);
  }

  /**
   * 写持久层（fire-and-forget）：扩展存储优先，无扩展环境回落 IndexedDB
   */
  function persist(key, value) {
    if (extensionStorage()) {
      watchStorage();
      storageSet(key, value);
    } else {
      dbSet(key, value);
    }
  }

  /**
   * 写入：内存 LRU（带逐出）+ 持久层 fire-and-forget
   *
   * @param {string} text
   * @param {string} targetLanguage
   * @param {string|Object} engine 引擎描述（见 cacheKey）
   * @param {string} value
   * @param {Object} [options] { memoryOnly: true } = 预取产物，只进内存、不落盘；
   *        被 get 真实命中时再提升为正式条目（见 get）。
   */
  function set(text, targetLanguage, engine, value, options) {
    var key = cacheKey(text, targetLanguage, engine);
    remember(key, value);
    if (options && options.memoryOnly) {
      memoryOnlyKeys.add(key);
      return;
    }
    memoryOnlyKeys.delete(key);
    persist(key, value);
  }

  /**
   * 清空全部缓存（内存 + IndexedDB）
   */
  function clear() {
    map.clear();
    memoryOnlyKeys.clear();
    if (extensionStorage()) {
      watchStorage();
      storageClear();
    } else {
      dbClear();
    }
  }

  return {
    MAX_SIZE: MAX_SIZE,
    KEY_VERSION: KEY_VERSION,
    cacheKey: cacheKey,
    endpointDigest: endpointDigest,
    get: get,
    getPersisted: getPersisted,
    set: set,
    clear: clear
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { TranslationCache: TranslationCache };
}
