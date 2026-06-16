/**
 * Page Translate - 全文翻译双语对照
 * 
 * 在原文块后追加翻译，不修改原文 DOM
 * 依赖 config.js 导出的全局变量 (window.*)
 */

(function () {
  if (window.aiPageTranslateLoaded) return;
  window.aiPageTranslateLoaded = true;

  // ==================== 常量 ====================

  var LOG_PREFIX = '[AI Translator][Page]';
  var MIN_TEXT_LENGTH = 2;
  var CONCURRENCY_LOCAL = 5;       // LOCAL 模式并发数
  var BATCH_SIZE_REMOTE = 10;      // REMOTE 模式每批段落数
  // 翻译结果缓存：{原文文本 → 译文文本}，切换显示/隐藏不需重新翻译
  var translationCache = new Map();
  // 译文是否处于隐藏状态（DOM 节点保留，仅 display:none）
  var translationsHidden = false;

  // ==================== IndexedDB 持久化缓存 ====================

  var DB_NAME = 'ChromeAITranslateCache';
  var DB_VERSION = 1;
  var STORE_NAME = 'translations';
  var _db = null;

  function openDB() {
    if (_db) return Promise.resolve(_db);
    return new Promise(function (resolve, reject) {
      var request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'sourceText' });
        }
      };
      request.onsuccess = function (e) {
        _db = e.target.result;
        resolve(_db);
      };
      request.onerror = function (e) {
        console.warn(LOG_PREFIX, 'IndexedDB open failed:', e.target.error);
        resolve(null);
      };
    });
  }

  function dbGet(sourceText) {
    return openDB().then(function (db) {
      if (!db) return undefined;
      return new Promise(function (resolve) {
        var tx = db.transaction(STORE_NAME, 'readonly');
        var store = tx.objectStore(STORE_NAME);
        var req = store.get(sourceText);
        req.onsuccess = function () {
          resolve(req.result ? req.result.translatedText : undefined);
        };
        req.onerror = function () {
          resolve(undefined);
        };
      });
    });
  }

  function dbSet(sourceText, translatedText) {
    openDB().then(function (db) {
      if (!db) return;
      var tx = db.transaction(STORE_NAME, 'readwrite');
      var store = tx.objectStore(STORE_NAME);
      store.put({ sourceText: sourceText, translatedText: translatedText, createdAt: Date.now() });
    }).catch(function (err) {
      console.warn(LOG_PREFIX, 'IndexedDB write failed:', err);
    });
  }

  function dbClear() {
    openDB().then(function (db) {
      if (!db) return;
      var tx = db.transaction(STORE_NAME, 'readwrite');
      var store = tx.objectStore(STORE_NAME);
      store.clear();
    }).catch(function (err) {
      console.warn(LOG_PREFIX, 'IndexedDB clear failed:', err);
    });
  }

  // ==================== DOM 引擎 ====================

  /**
   * 检查元素是否可见
   */
  function isVisible(el) {
    if (el.offsetParent === null && el.tagName !== 'BODY') return false;
    try {
      var style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden';
    } catch (_) {
      return true;
    }
  }

  /**
   * 收集页面中的 <p> 和 <h1>~<h6> 元素进行翻译
   */
  function collectTextBlocks(root) {
    var blocks = [];
    var elements = root.querySelectorAll('p, h1, h2, h3, h4, h5, h6');

    for (var i = 0; i < elements.length; i++) {
      var el = elements[i];
      if (!isVisible(el)) continue;
      if (el.hasAttribute('data-ai-translated')) continue;
      var text = el.textContent.trim();
      if (text.length < MIN_TEXT_LENGTH) continue;
      blocks.push({ element: el, text: text });
    }

    return blocks;
  }

  // ==================== 翻译管线 ====================

  /**
   * 翻译单段文本（复用 background.js 的 translate 通道）
   */
  function translateSingle(text) {
    return chrome.runtime.sendMessage({
      action: 'translate',
      text: text
    }).then(function (response) {
      if (!response || response.success === false) {
        throw new Error(response ? response.error : '翻译请求无响应');
      }
      return response.translation;
    });
  }

  /**
   * 解析 REMOTE 批处理返回的编号格式
   * 期望格式: [1] 翻译文本\n[2] 翻译文本\n...
   * 失败时返回整个文本作为单条结果
   */
  function parseBatchResponse(response, expectedCount) {
    var translations = [];
    var lines = response.split('\n');

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var match = line.match(/^\[(\d+)\]\s*(.*)/);
      if (match) {
        var idx = parseInt(match[1], 10) - 1;
        translations[idx] = match[2].trim();
      }
    }

    // 格式解析失败时整个作为单条
    if (translations.length === 0) {
      return [response.trim()];
    }

    // 填补空缺
    for (var j = 0; j < expectedCount; j++) {
      if (!translations[j]) translations[j] = '';
    }
    return translations;
  }

  /**
   * 分批翻译所有文本块，每翻完一段立即插入到页面
   * LOCAL：并发 5 条逐段翻译，完成后立即插入
   * REMOTE：按批合并发送，整批解析后逐条插入
   */
  async function translateBlocks(blocks, mode) {
    var total = blocks.length;
    if (total === 0) return;

    var startTime = Date.now();
    console.log(LOG_PREFIX, 'Starting translation of', total, 'blocks, mode:', mode);

    showProgress(0, total);
    var completed = 0;

    if (mode === window.TRANSLATION_MODE.LOCAL) {
      // LOCAL 模式 — 并发 5 条，每完成一条立刻插入
      var batches = [];
      for (var i = 0; i < blocks.length; i += CONCURRENCY_LOCAL) {
        batches.push(blocks.slice(i, i + CONCURRENCY_LOCAL));
      }
      for (var b = 0; b < batches.length; b++) {
        var batch = batches[b];
        await Promise.allSettled(
          batch.map(async function (block) {
            try {
              // 1. 查 Map 缓存（同步，最快）
              var cached = translationCache.get(block.text);
              if (cached !== undefined) {
                insertTranslation(block.element, cached);
                return;
              }
              // 2. 查 IndexedDB 持久化缓存（异步，页面刷新后仍可用）
              var dbCached = await dbGet(block.text);
              if (dbCached !== undefined) {
                translationCache.set(block.text, dbCached);
                insertTranslation(block.element, dbCached);
                return;
              }
              // 3. 调用翻译 API
              var translation = await translateSingle(block.text);
              translationCache.set(block.text, translation);
              insertTranslation(block.element, translation);
              // 4. 异步写入 IndexedDB，不阻塞 UI
              dbSet(block.text, translation);
            } catch (err) {
              console.warn(LOG_PREFIX, 'Block translation failed:', err);
            }
          })
        );
        completed += batch.length;
        showProgress(completed, total);
      }
    } else {
      // REMOTE 模式 — 按批合并发送，整批解析后逐条插入
      var remoteBatches = [];
      for (var k = 0; k < blocks.length; k += BATCH_SIZE_REMOTE) {
        remoteBatches.push(blocks.slice(k, k + BATCH_SIZE_REMOTE));
      }
      for (var m = 0; m < remoteBatches.length; m++) {
        var rBatch = remoteBatches[m];
        var numberedText = rBatch.map(function (block, idx) {
          return '[' + (idx + 1) + '] ' + block.text;
        }).join('\n\n');

        try {
          var response = await translateSingle(numberedText);
          var parsed = parseBatchResponse(response, rBatch.length);
          for (var p = 0; p < rBatch.length; p++) {
            if (parsed[p]) {
              translationCache.set(rBatch[p].text, parsed[p]);
              insertTranslation(rBatch[p].element, parsed[p]);
              dbSet(rBatch[p].text, parsed[p]);
            }
          }
        } catch (err) {
          console.warn(LOG_PREFIX, 'Batch translation failed:', err);
        }
        completed += rBatch.length;
        showProgress(completed, total);
      }
    }

    var elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(LOG_PREFIX, 'Translation completed:', completed, '/', total, 'blocks in', elapsed, 's');
  }

  // ==================== 插入 + 还原 ====================

  /**
   * 在原文块后插入翻译行
   * 复制原文的字体/颜色/宽度等 computed 样式，保持视觉一致
   */
  function insertTranslation(blockEl, translation) {
    var div = document.createElement('div');
    div.className = 'ai-translation';
    div.textContent = translation;
    div.setAttribute('data-ai-is-translation', 'true');
    blockEl.setAttribute('data-ai-translated', 'true');

    // 复制原文的字体/文本样式
    var orig = window.getComputedStyle(blockEl);
    div.style.fontFamily = orig.fontFamily;
    div.style.fontSize = orig.fontSize;
    div.style.fontWeight = orig.fontWeight;
    div.style.lineHeight = orig.lineHeight;
    div.style.color = orig.color;
    div.style.textAlign = orig.textAlign;
    div.style.letterSpacing = orig.letterSpacing;
    div.style.wordSpacing = orig.wordSpacing;

    // 限制最大宽度 == 原文宽度，防止撑开布局
    div.style.maxWidth = blockEl.offsetWidth + 'px';
    if (orig.boxSizing) div.style.boxSizing = orig.boxSizing;

    blockEl.after(div);
  }

  /**
   * 还原全文翻译
   */
  function revertAll() {
    var translations = document.querySelectorAll('.ai-translation');
    for (var i = 0; i < translations.length; i++) {
      translations[i].remove();
    }
    var originals = document.querySelectorAll('[data-ai-translated]');
    for (var j = 0; j < originals.length; j++) {
      originals[j].removeAttribute('data-ai-translated');
    }
    translationCache.clear();
    translationsHidden = false;
    dbClear();
    console.log(LOG_PREFIX, 'Reverted all translations');
  }

  function hideTranslations() {
    var nodes = document.querySelectorAll('.ai-translation');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      el.style.display = 'none';
      el.setAttribute('data-ai-hidden', 'true');
    }
    translationsHidden = true;
    console.log(LOG_PREFIX, 'Translations hidden');
  }

  function showTranslations() {
    var nodes = document.querySelectorAll('[data-ai-hidden]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      el.style.display = '';
      el.removeAttribute('data-ai-hidden');
    }
    translationsHidden = false;
    console.log(LOG_PREFIX, 'Translations shown');
  }

  /**
   * 检查是否已有翻译
   */
  function hasExistingTranslation() {
    return document.querySelector('.ai-translation') !== null;
  }

  // ==================== 进度条 ====================

  function showProgress(current, total) {
    var bar = document.getElementById('ai-translate-progress-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'ai-translate-progress-bar';
      document.body.prepend(bar);
    }
    var pct = total > 0 ? Math.round((current / total) * 100) : 0;
    bar.style.width = pct + '%';
    if (current === total) {
      setTimeout(function () {
        if (bar && bar.parentNode) bar.remove();
      }, 1500);
    }
  }

  // ==================== 主流程 ====================

  var isTranslating = false;

  async function toggleTranslate() {
    if (isTranslating) return;

    // 译文隐藏 → 显示（零 API 调用）
    if (translationsHidden) {
      showTranslations();
      return;
    }

    // 译文存在 → 隐藏（零 API 调用）
    if (hasExistingTranslation()) {
      hideTranslations();
      return;
    }

    // 无译文 → 执行翻译
    isTranslating = true;

    try {
      var config = await window.loadConfig();
      var mode = window.getEffectiveMode(config);

      if (mode === window.TRANSLATION_MODE.REMOTE && (!config.apiKey || config.apiKey.trim() === '')) {
        throw new Error('远程翻译模式需要配置 API 密钥，请先在设置页配置');
      }

      console.log(LOG_PREFIX, 'Starting full-page translate, mode:', mode);

      var blocks = collectTextBlocks(document.body);
      if (blocks.length === 0) {
        console.log(LOG_PREFIX, 'No text blocks found');
        return;
      }
      console.log(LOG_PREFIX, 'Found', blocks.length, 'text blocks');

      await translateBlocks(blocks, mode);
    } catch (err) {
      console.error(LOG_PREFIX, 'Full-page translate failed:', err);
      var bar = document.getElementById('ai-translate-progress-bar');
      if (bar) bar.remove();
      showToast(err.message || '翻译失败');
    } finally {
      isTranslating = false;
    }
  }

  // ==================== Toast 提示 ====================

  var toastTimer = null;

  function showToast(message) {
    var existing = document.getElementById('ai-translate-toast');
    if (existing) existing.remove();
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }

    var toast = document.createElement('div');
    toast.id = 'ai-translate-toast';
    toast.textContent = message;
    Object.assign(toast.style, {
      position: 'fixed',
      bottom: '80px',
      right: '20px',
      background: '#dc3545',
      color: '#fff',
      padding: '10px 18px',
      borderRadius: '8px',
      fontSize: '13px',
      fontWeight: '500',
      boxShadow: '0 4px 16px rgba(0,0,0,0.2)',
      zIndex: '2147483647',
      fontFamily: '-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif',
      maxWidth: '320px',
      wordBreak: 'break-word',
      animation: 'ai-translate-menu-in 0.2s ease-out'
    });
    document.body.appendChild(toast);

    toastTimer = setTimeout(function () {
      if (toast.parentNode) toast.remove();
      toastTimer = null;
    }, 5000);
  }

  // ==================== FAB + 菜单 UI ====================

  var fabMenu = null;

  /**
   * 创建 FAB 悬浮按钮
   */
  function createFAB() {
    var existingFab = document.querySelector('.ai-translate-fab');
    if (existingFab) return;

    var fab = document.createElement('div');
    fab.className = 'ai-translate-fab';
    fab.textContent = '译';
    fab.setAttribute('title', '全文翻译');

    fab.addEventListener('click', function (e) {
      e.stopPropagation();
      toggleMenu();
    });

    document.body.appendChild(fab);
    console.log(LOG_PREFIX, 'FAB created');
  }

  function toggleMenu() {
    if (fabMenu) {
      removeMenu();
      return;
    }
    createMenu();
  }

  function removeMenu() {
    if (fabMenu) {
      fabMenu.remove();
      fabMenu = null;
    }
  }

  function createMenu() {
    removeMenu();

    var menu = document.createElement('div');
    menu.className = 'ai-translate-menu';
    fabMenu = menu;

    var translateLabel = translationsHidden ? '🌐 显示译文' :
      (hasExistingTranslation() ? '👁️ 隐藏译文' : '🌐 双语翻译');
    var revertLabel = hasExistingTranslation() ? '🗑️ 清除缓存' : '↩️ 还原原文';

    menu.innerHTML =
      '<button class="ai-translate-menu-btn" data-action="translate">' + translateLabel + '</button>' +
      '<button class="ai-translate-menu-btn" data-action="revert">' + revertLabel + '</button>' +
      '<button class="ai-translate-menu-btn" data-action="close">✕ 关闭</button>';

    menu.addEventListener('click', function (e) {
      var btn = e.target.closest('.ai-translate-menu-btn');
      if (!btn) return;
      var action = btn.getAttribute('data-action');
      handleMenuAction(action, btn);
    });

    // 点击菜单外关闭
    setTimeout(function () {
      document.addEventListener('click', handleOutsideMenuClick);
    }, 0);

    var fab = document.querySelector('.ai-translate-fab');
    if (fab && fab.parentNode) {
      fab.parentNode.insertBefore(menu, fab.nextSibling);
    } else {
      document.body.appendChild(menu);
    }
  }

  function handleOutsideMenuClick(e) {
    if (!fabMenu) {
      document.removeEventListener('click', handleOutsideMenuClick);
      return;
    }
    if (!fabMenu.contains(e.target) && !e.target.closest('.ai-translate-fab')) {
      removeMenu();
      document.removeEventListener('click', handleOutsideMenuClick);
    }
  }

  function handleMenuAction(action, btn) {
    switch (action) {
      case 'translate':
        btn.disabled = true;
        if (!translationsHidden && !hasExistingTranslation()) {
          btn.textContent = '⏳ 翻译中...';
          btn.classList.add('is-busy');
        }
        toggleTranslate().finally(function () {
          btn.disabled = false;
          btn.classList.remove('is-busy');
          btn.classList.remove('is-done');
          removeMenu();
        });
        break;
      case 'revert':
        revertAll();
        removeMenu();
        break;
      case 'close':
        removeMenu();
        break;
    }
  }

  // ==================== 消息监听 ====================

  chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
    if (request.action === 'trigger-page-translate') {
      toggleTranslate().then(function () {
        sendResponse({ success: true });
      }).catch(function (err) {
        sendResponse({ success: false, error: err.message });
      });
      return true;
    }
    return false;
  });

  // ==================== 初始化 ====================

  // 检查 document.body 是否就绪
  function init() {
    if (!document.body) {
      setTimeout(init, 100);
      return;
    }
    // 读取配置决定是否显示 FAB
    window.loadConfig().then(function (config) {
      if (config.showPageTranslateFab) {
        createFAB();
        console.log(LOG_PREFIX, 'Initialized with FAB');
      } else {
        console.log(LOG_PREFIX, 'FAB disabled by config');
      }
    }).catch(function (err) {
      console.error(LOG_PREFIX, 'Init failed:', err);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  console.log(LOG_PREFIX, 'Script loaded');
})();
