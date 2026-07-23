/**
 * Page Translate - 区域选择双语翻译
 *
 * 用户点击 FAB 或按快捷键进入选取模式：鼠标悬停高亮区块，
 * 单击该区块仅翻译该区块。译文追加在原文下方，带淡背景。
 * 每段译文右上角有 × 按钮可移除该段译文（缓存保留）。
 * 依赖 config.js 导出的全局变量 (window.*)
 */

(function () {
  if (window.aiPageTranslateLoaded) return;
  window.aiPageTranslateLoaded = true;

  // ==================== 常量 ====================

  var fabDismissed = false;
var fabMenuHideTimer = null;
  var LOG_PREFIX = '[AI Translator][Page]';
  var MIN_TEXT_LENGTH = 2;
  // 可翻译块候选标签
  var PICKABLE_TAGS = ['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TD', 'TH', 'BLOCKQUOTE', 'PRE', 'DIV'];
  // 用于 querySelectorAll 查找所有可翻译块
  var PICKABLE_SELECTOR = PICKABLE_TAGS.join(', ').toLowerCase();
  // 排除：交互元素内部不选
  var INTERACTIVE_SELECTOR = 'button, a[href], [role="button"], [role="tab"], summary, select, input, textarea';

  // 翻译结果缓存：{原文文本 → 译文文本}
  var translationCache = new Map();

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

  // ==================== DOM 工具 ====================

  function isVisible(el) {
    if (el.tagName === 'BODY') return true;
    var style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    // position:fixed 元素的 offsetParent 始终为 null（即便可见），
    // 必须特殊处理，否则 fixed/sticky 导航栏/侧边栏会被 picker 跳过
    if (el.offsetParent === null && style.position !== 'fixed') return false;
    return true;
  }

  /**
   * 判断元素是否为代码块（不应翻译）
   * - <code> 元素本身
   * - <pre> 包含 <code> 子元素
   * - 任何块：移除所有 <code> 子元素后剩余文本不足 MIN_TEXT_LENGTH（即内容主要来自 code）
   *
   * 性能优化：旧实现用 cloneNode(true) 克隆整个子树再 remove，
   * 对大块元素性能差。新实现只统计 <code> 元素的总文本长度，
   * 与元素总文本长度比较，避免 DOM 克隆开销。
   */
  function isCodeBlock(el) {
    if (el.tagName === 'CODE') return true;
    if (el.tagName === 'PRE') return true;
    var codeEls = el.querySelectorAll('code');
    if (codeEls.length === 0) return false;
    var totalLen = el.textContent.trim().length;
    if (totalLen < MIN_TEXT_LENGTH) return true;
    var codeLen = 0;
    for (var i = 0; i < codeEls.length; i++) {
      codeLen += codeEls[i].textContent.trim().length;
    }
    // code 文本占比 > 70% 视为代码块
    return codeLen / totalLen > 0.7;
  }

  // ==================== 翻译通道 ====================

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

  function splitSentences(text) {
    // 保留句末标点和其后空白，避免后续 join 时丢失句间空格
    // 匹配 [.!?] 加至少一个空白字符（用于切分，但保留原空白）
    var re = /[.!?](?=\s+[A-Z0-9"'])/g;
    var chunks = [];
    var prev = 0;
    var match;
    while ((match = re.exec(text)) !== null) {
      // 切片包含到标点为止（不含标点后的空白），后续 join 时用空格补回
      chunks.push(text.slice(prev, match.index + 1).trim());
      // 跳过标点后的空白
      var after = text.slice(match.index + 1);
      var leadingWsMatch = after.match(/^\s+/);
      prev = match.index + 1 + (leadingWsMatch ? leadingWsMatch[0].length : 0);
    }
    var remaining = text.slice(prev).trim();
    if (remaining) chunks.push(remaining);
    return chunks.filter(Boolean);
  }

  async function translateWithSplitting(text) {
    text = text.replace(/\s+/g, ' ').trim();
    var chunks = splitSentences(text);
    if (chunks.length === 1) {
      return await translateSingle(text);
    }
    var results = [];
    for (var i = 0; i < chunks.length; i++) {
      results.push(await translateSingle(chunks[i]));
    }
    // 用空格拼接译文：英→英/英→法等非中文目标语言需要保留句间分隔；
    // 中文目标语言下译文本身的标点已含句号，多余空格不影响阅读
    return results.join(' ');
  }

  // ==================== 单块翻译 ====================

  /**
   * 翻译单个区块：Map → IndexedDB → API，命中即插入，否则翻译后插入并写缓存
   */
  async function translateSingleBlock(blockEl) {
    var text = blockEl.textContent.trim();
    if (text.length < MIN_TEXT_LENGTH) return;
    // 代码块不翻译
    if (isCodeBlock(blockEl)) return;
    // 防止并发重复翻译：标记 pending 状态
    // findPickable / collectLeafTextBlocks 会跳过 data-ai-translated 的块，
    // 但属性是在 insertTranslation 才设置的——API 请求期间用户可能再次进
    // picker 模式点同一块，触发重复 API 调用。这里用 'pending' 占位
    if (blockEl.hasAttribute('data-ai-translated')) return;
    blockEl.setAttribute('data-ai-translated', 'pending');

    try {
      // 1. Map 缓存
      var cached = translationCache.get(text);
      if (cached !== undefined) {
        insertTranslation(blockEl, cached);
        return;
      }
      // 2. IndexedDB 缓存
      var dbCached = await dbGet(text);
      if (dbCached !== undefined) {
        translationCache.set(text, dbCached);
        insertTranslation(blockEl, dbCached);
        return;
      }
      // 3. API 翻译
      var translation = await translateWithSplitting(text);
      translationCache.set(text, translation);
      // insertTranslation 会把 data-ai-translated 从 'pending' 改成 'true'
      insertTranslation(blockEl, translation);
      dbSet(text, translation);
    } catch (err) {
      // 翻译失败：清除 pending 标记，允许下次重试
      blockEl.removeAttribute('data-ai-translated');
      throw err;
    }
  }

  // ==================== 插入 + 取消 ====================

  function insertTranslation(blockEl, translation) {
    var tag = blockEl.tagName;
    var wrapper;

    if (tag === 'LI') {
      wrapper = document.createElement('li');
    } else if (tag === 'TD' || tag === 'TH') {
      // 表格单元格内只能放块级子元素
      wrapper = document.createElement('div');
    } else {
      // 用与原文相同的标签（p→p, h1→h1, blockquote→blockquote 等）
      // 作为兄弟元素插入时结构合法，且继承页面天然的段落间距
      wrapper = document.createElement(tag.toLowerCase());
    }

    wrapper.className = 'ai-translation';
    wrapper.textContent = translation;
    wrapper.setAttribute('data-ai-is-translation', 'true');
    blockEl.setAttribute('data-ai-translated', 'true');

    // 压缩原文 margin-bottom 使译文紧贴原文；取消时恢复
    var origMarginBottom = blockEl.style.getPropertyValue('margin-bottom');
    var origMarginPriority = blockEl.style.getPropertyPriority('margin-bottom');
    blockEl.style.setProperty('margin-bottom', '4px', 'important');
    blockEl.setAttribute('data-ai-orig-mb', origMarginBottom);
    blockEl.setAttribute('data-ai-orig-mb-pri', origMarginPriority);

    // 取消按钮
    var cancelBtn = document.createElement('span');
    cancelBtn.className = 'ai-translation-cancel';
    cancelBtn.textContent = '\u00D7';
    cancelBtn.setAttribute('title', '取消此段译文');
    cancelBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      wrapper.remove();
      blockEl.removeAttribute('data-ai-translated');
      // 恢复原文原始 margin-bottom
      blockEl.style.removeProperty('margin-bottom');
      var savedMb = blockEl.getAttribute('data-ai-orig-mb');
      var savedPri = blockEl.getAttribute('data-ai-orig-mb-pri');
      if (savedMb && savedMb !== '') {
        blockEl.style.setProperty('margin-bottom', savedMb, savedPri || '');
      }
      blockEl.removeAttribute('data-ai-orig-mb');
      blockEl.removeAttribute('data-ai-orig-mb-pri');
    });
    wrapper.appendChild(cancelBtn);

    // 复制原文样式
    var orig = window.getComputedStyle(blockEl);
    wrapper.style.fontFamily = orig.fontFamily;
    wrapper.style.fontSize = orig.fontSize;
    wrapper.style.fontWeight = orig.fontWeight;
    wrapper.style.lineHeight = orig.lineHeight;
    wrapper.style.color = orig.color;
    wrapper.style.textAlign = orig.textAlign;
    wrapper.style.letterSpacing = orig.letterSpacing;
    wrapper.style.wordSpacing = orig.wordSpacing;

    if (tag === 'TD' || tag === 'TH') {
      blockEl.appendChild(wrapper);
    } else if (tag === 'LI') {
      blockEl.parentNode.insertBefore(wrapper, blockEl.nextSibling);
    } else {
      blockEl.after(wrapper);
    }
  }

  // ==================== 选区模式 ====================

  var pickerActive = false;
  var currentPick = null;
  var overlay = null;
  var savedUserSelect = null;
  var lastMoveTime = 0;

  function enterPickerMode() {
    if (pickerActive) return;
    pickerActive = true;

    // 创建覆盖层
    overlay = document.createElement('div');
    overlay.className = 'ai-picker-overlay';
    overlay.style.display = 'none';
    document.documentElement.appendChild(overlay);

    // 禁用文本选择
    savedUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';

    document.addEventListener('mousemove', onPickerMove, true);
    document.addEventListener('click', onPickerClick, true);
    document.addEventListener('keydown', onPickerKeyDown, true);
    document.addEventListener('mousedown', onPickerMouseDown, true);

    showToast('点击要翻译的区块，按 Esc 退出', 'info');
    console.log(LOG_PREFIX, 'Picker mode entered');
  }

  function exitPickerMode() {
    if (!pickerActive) return;
    pickerActive = false;
    currentPick = null;

    document.removeEventListener('mousemove', onPickerMove, true);
    document.removeEventListener('click', onPickerClick, true);
    document.removeEventListener('keydown', onPickerKeyDown, true);
    document.removeEventListener('mousedown', onPickerMouseDown, true);

    if (overlay) {
      overlay.remove();
      overlay = null;
    }
    document.body.style.userSelect = savedUserSelect || '';
    console.log(LOG_PREFIX, 'Picker mode exited');
  }

  /**
   * 找到鼠标位置下最近的"可翻译块"
   */
  function findPickable(clientX, clientY) {
    // 临时隐藏覆盖层以便 elementFromPoint 穿透
    var prevDisplay = overlay.style.display;
    overlay.style.display = 'none';
    var el = document.elementFromPoint(clientX, clientY);
    overlay.style.display = prevDisplay;

    if (!el) return null;
    // 排除译文自身和取消按钮
    if (el.closest('.ai-translation')) return null;
    // 排除 FAB 与 toast（picker 模式不可翻译自身 UI）
    if (el.closest('.ai-translate-fab, #ai-translate-toast')) return null;
    // 排除交互元素内部
    if (el.closest(INTERACTIVE_SELECTOR)) return null;

    // 向上找最近的候选块
    var node = el;
    while (node && node !== document.body) {
      if (PICKABLE_TAGS.indexOf(node.tagName) !== -1 &&
          isVisible(node) &&
          !node.hasAttribute('data-ai-translated') &&
          !isCodeBlock(node) &&
          node.textContent.trim().length >= MIN_TEXT_LENGTH &&
          !node.closest('details:not([open])')) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  function positionOverlay(rect) {
    if (!overlay) return;
    overlay.style.display = 'block';
    overlay.style.left = (rect.left + window.scrollX) + 'px';
    overlay.style.top = (rect.top + window.scrollY) + 'px';
    overlay.style.width = rect.width + 'px';
    overlay.style.height = rect.height + 'px';
  }

  function onPickerMove(e) {
    if (!pickerActive) return;
    // 节流 ~16ms
    var now = Date.now();
    if (now - lastMoveTime < 16) return;
    lastMoveTime = now;

    var pick = findPickable(e.clientX, e.clientY);
    currentPick = pick;
    if (pick) {
      positionOverlay(pick.getBoundingClientRect());
    } else if (overlay) {
      overlay.style.display = 'none';
    }
  }

  /**
   * 判断元素是否为叶子文本块（无可翻译子块）
   */
  function isLeafTextBlock(el) {
    return el.querySelector(PICKABLE_SELECTOR) === null;
  }

  /**
   * 收集容器内的叶子文本块（排除已翻译/不可见/交互元素/译文自身）
   */
  function collectLeafTextBlocks(root) {
    var blocks = [];
    var elements = root.querySelectorAll(PICKABLE_SELECTOR);
    for (var i = 0; i < elements.length; i++) {
      var el = elements[i];
      if (!isVisible(el)) continue;
      if (el.hasAttribute('data-ai-translated')) continue;
      if (el.closest('.ai-translation')) continue;
      if (el.closest(INTERACTIVE_SELECTOR)) continue;
      if (el.closest('details:not([open])')) continue;
      if (isCodeBlock(el)) continue;
      // 跳过非叶子（含有子可翻译块）
      if (el.querySelector(PICKABLE_SELECTOR)) continue;
      if (el.textContent.trim().length < MIN_TEXT_LENGTH) continue;
      blocks.push(el);
    }
    return blocks;
  }

  /**
   * 翻译选取的区块：
   * - 叶子块直接翻译
   * - 容器块遍历内部所有叶子文本块，并发翻译
   */
  async function translatePickedBlock(blockEl) {
    if (isLeafTextBlock(blockEl)) {
      await translateSingleBlock(blockEl);
      return;
    }
    var blocks = collectLeafTextBlocks(blockEl);
    if (blocks.length === 0) {
      // 无叶子块，降级为整块翻译
      await translateSingleBlock(blockEl);
      return;
    }
    showToast('正在翻译 ' + blocks.length + ' 个文本块...', 'info');
    var CONCURRENCY = 5;
    for (var i = 0; i < blocks.length; i += CONCURRENCY) {
      var batch = blocks.slice(i, i + CONCURRENCY);
      await Promise.allSettled(batch.map(function (b) {
        return translateSingleBlock(b).catch(function (err) {
          console.warn(LOG_PREFIX, 'Block translation failed:', err);
        });
      }));
    }
  }

  function onPickerClick(e) {
    if (!pickerActive) return;
    // 忽略 FAB 自身产生的 click（FAB 点击→mouseup→enterPickerMode→浏览器补发 click）
    if (e.target.closest('.ai-translate-fab')) return;
    e.preventDefault();
    e.stopPropagation();
    // 立即停止冒泡，避免触发页面原有点击

    var target = currentPick;
    if (target) {
      translatePickedBlock(target).catch(function (err) {
        console.warn(LOG_PREFIX, 'Block translation failed:', err);
        showToast(err.message || '翻译失败');
      });
    }
    // 选完一块即退出
    exitPickerMode();
  }

  function onPickerKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      exitPickerMode();
    }
  }

  function onPickerMouseDown(e) {
    if (!pickerActive) return;
    // 点空白（无 currentPick）退出
    if (!currentPick) {
      exitPickerMode();
    }
  }

  // ==================== 还原全部 ====================

  function revertAll() {
    var translations = document.querySelectorAll('.ai-translation');
    for (var i = 0; i < translations.length; i++) {
      translations[i].remove();
    }
    var originals = document.querySelectorAll('[data-ai-translated]');
    for (var j = 0; j < originals.length; j++) {
      var el = originals[j];
      el.removeAttribute('data-ai-translated');
      // 恢复原文原始 margin-bottom
      var savedMb = el.getAttribute('data-ai-orig-mb');
      var savedPri = el.getAttribute('data-ai-orig-mb-pri');
      if (savedMb !== null) {
        el.style.removeProperty('margin-bottom');
        if (savedMb && savedMb !== '') {
          el.style.setProperty('margin-bottom', savedMb, savedPri || '');
        }
        el.removeAttribute('data-ai-orig-mb');
        el.removeAttribute('data-ai-orig-mb-pri');
      }
    }
    translationCache.clear();
    dbClear();
    console.log(LOG_PREFIX, 'Reverted all translations');
  }

  // ==================== Toast ====================

  var toastTimer = null;

  function showToast(message, type) {
    var existing = document.getElementById('ai-translate-toast');
    if (existing) existing.remove();
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }

    var toast = document.createElement('div');
    toast.id = 'ai-translate-toast';
    toast.textContent = message;
    var bg = type === 'info' ? '#667eea' : '#dc3545';
    Object.assign(toast.style, {
      position: 'fixed',
      bottom: '80px',
      right: '20px',
      background: bg,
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
    document.documentElement.appendChild(toast);

    toastTimer = setTimeout(function () {
      if (toast.parentNode) toast.remove();
      toastTimer = null;
    }, 5000);
  }

  function scheduleFabMenuHide() {
    cancelFabMenuHide();
    fabMenuHideTimer = setTimeout(function () {
      var menu = document.querySelector('.ai-fab-menu');
      if (menu) menu.remove();
    }, 300);
  }

  function cancelFabMenuHide() {
    if (fabMenuHideTimer) {
      clearTimeout(fabMenuHideTimer);
      fabMenuHideTimer = null;
    }
  }

  // ==================== FAB ====================

  /**
   * 鼠标悬停 FAB 时弹出小菜单，让用户选「文本选区翻译」或「图片选区翻译」
   * 菜单定位在 FAB 上方，鼠标移出 FAB/菜单后约 300ms 自动关闭
   */
  function showFabMenu(fab) {
    // 移除已有菜单
    var existing = document.querySelector('.ai-fab-menu');
    if (existing) existing.remove();

    var fabRect = fab.getBoundingClientRect();
    var menu = document.createElement('div');
    menu.className = 'ai-fab-menu';

    // 两个选项
    var textItem = document.createElement('div');
    textItem.className = 'ai-fab-menu-item';
    textItem.innerHTML = '<span class="ai-fab-menu-icon">🌐</span><span>文本选区翻译</span>';
    textItem.addEventListener('click', function (e) {
      e.stopPropagation();
      cancelFabMenuHide();
      menu.remove();
      enterPickerMode();
    });

    var imageItem = document.createElement('div');
    imageItem.className = 'ai-fab-menu-item';
    imageItem.innerHTML = '<span class="ai-fab-menu-icon">🖼️</span><span>图片选区翻译</span>';
    imageItem.addEventListener('click', function (e) {
      e.stopPropagation();
      cancelFabMenuHide();
      menu.remove();
      window.dispatchEvent(new CustomEvent('ai-translator:trigger-image-picker'));
    });

    menu.appendChild(textItem);
    menu.appendChild(imageItem);
    document.documentElement.appendChild(menu);

    // 菜单 hover：防止从 FAB 移到菜单时菜单消失
    menu.addEventListener('mouseenter', cancelFabMenuHide);
    menu.addEventListener('mouseleave', function () {
      scheduleFabMenuHide();
    });

    // 定位到 FAB 上方
    var menuRect = menu.getBoundingClientRect();
    var menuLeft = fabRect.left + fabRect.width / 2 - menuRect.width / 2;
    var menuTop = fabRect.top - menuRect.height - 8;
    // 边界 clamp
    menuLeft = Math.max(8, Math.min(window.innerWidth - menuRect.width - 8, menuLeft));
    if (menuTop < 8) {
      // 上方空间不足，放 FAB 下方
      menuTop = fabRect.bottom + 8;
    }
    menu.style.left = menuLeft + 'px';
    menu.style.top = menuTop + 'px';

    // 点击外部关闭菜单（鼠标移出 FAB/菜单后点击外部才关闭）
    var closeHandler = function (e) {
      if (!menu.contains(e.target) && e.target !== fab) {
        cancelFabMenuHide();
        menu.remove();
        document.removeEventListener('mousedown', closeHandler, true);
      }
    };
    // 延迟绑定，避免触发菜单的同一个 mousedown 立即关闭
    setTimeout(function () {
      document.addEventListener('mousedown', closeHandler, true);
    }, 0);
  }

  function clampFabPos(x, y, w, h) {
    return {
      x: Math.max(4, Math.min(window.innerWidth - w - 4, x)),
      y: Math.max(4, Math.min(window.innerHeight - h - 4, y))
    };
  }

  function createFAB(config) {
    if (fabDismissed) return;
    var existingFab = document.querySelector('.ai-translate-fab');
    if (existingFab) return;

    var fab = document.createElement('div');
    fab.className = 'ai-translate-fab';
    fab.textContent = '译';
    fab.setAttribute('title', '选区翻译（悬停展开菜单，拖动移动位置）');

    // 拖动 vs 点击判定
    var mouseDownX = 0, mouseDownY = 0, mouseDownTime = 0, isDragging = false, moved = false;

    // 命名函数引用，便于 FAB 销毁时 removeEventListener（避免 listener 泄漏到 document）
    var onMouseMove = function (e) {
      if (!isDragging) return;
      var dx = e.clientX - mouseDownX;
      var dy = e.clientY - mouseDownY;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) moved = true;
      if (moved) {
        var rect = fab.getBoundingClientRect();
        var clamped = clampFabPos(e.clientX - rect.width / 2, e.clientY - rect.height / 2, rect.width, rect.height);
        fab.style.left = clamped.x + 'px';
        fab.style.top = clamped.y + 'px';
        fab.style.setProperty('right', 'auto', 'important');
        fab.style.setProperty('bottom', 'auto', 'important');
        fab.style.cursor = 'grabbing';
      }
    };

    var onMouseUp = function (e) {
      if (!isDragging) return;
      isDragging = false;
      fab.style.cursor = '';
      // 不再监听点击弹出菜单（改为 hover 触发）
      // 仅在拖动后保存位置
      if (moved) {
        var rect = fab.getBoundingClientRect();
        chrome.storage.sync.set({ fabPos: { x: Math.round(rect.left), y: Math.round(rect.top) } });
      }
    };

    fab.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      if (e.target === closeBtn) return; // × 按钮自己处理
      // 开始拖动时隐藏菜单
      cancelFabMenuHide();
      var openMenu = document.querySelector('.ai-fab-menu');
      if (openMenu) openMenu.remove();
      mouseDownX = e.clientX;
      mouseDownY = e.clientY;
      mouseDownTime = Date.now();
      isDragging = true;
      moved = false;
      e.preventDefault();
    });


    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);

    // hover 显示菜单
    fab.addEventListener('mouseenter', function () {
      if (isDragging) return;
      cancelFabMenuHide();
      // 如果已有菜单则不重复创建
      if (document.querySelector('.ai-fab-menu')) return;
      showFabMenu(fab);
    });
    fab.addEventListener('mouseleave', function () {
      // 延迟隐藏，允许鼠标移入菜单项
      scheduleFabMenuHide();
    });


    // FAB 销毁时移除全局 listener，避免泄漏
    fab._cleanupListeners = function () {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    };

    var closeBtn = document.createElement('span');
    closeBtn.className = 'ai-translate-fab-close';
    closeBtn.textContent = '\u00D7';
    closeBtn.setAttribute('title', '隐藏此按钮（刷新后重新显示）');
    closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      fabDismissed = true;
      // 移除全局监听器
      if (fab._cleanupListeners) fab._cleanupListeners();
      fab.remove();
    });
    fab.appendChild(closeBtn);

    // 挂到 documentElement（html）而非 body：
    // PDF.js 的 #outerContainer 是 position:relative + width/height:100%，
    // 完全覆盖 body 且内部有大量高 z-index 元素（toolbar z-index:100000），
    // 会创建独立的 stacking context。FAB 挂到 body 时，即便 z-index:2147483646，
    // 也可能因 stacking context 层级问题被 #outerContainer 的子元素遮挡。
    // 挂到 documentElement 可避开 body 内所有 stacking context 干扰。
    document.documentElement.appendChild(fab);

    // 强制内联 z-index，确保盖过 PDF.js 所有元素（最高 z-index:100001）
    fab.style.setProperty('z-index', '2147483647', 'important');

    // 应用保存的位置（需在 append 后读取 offsetWidth/Height）
    if (config && config.fabPos && typeof config.fabPos.x === 'number') {
      var w = fab.offsetWidth, h = fab.offsetHeight;
      var clamped = clampFabPos(config.fabPos.x, config.fabPos.y, w, h);
      fab.style.left = clamped.x + 'px';
      fab.style.top = clamped.y + 'px';
      fab.style.setProperty('right', 'auto', 'important');
      fab.style.setProperty('bottom', 'auto', 'important');
    }

    console.log(LOG_PREFIX, 'FAB created, appended to documentElement, display:', fab.style.display,
      'size:', fab.offsetWidth + 'x' + fab.offsetHeight,
      'pos:', fab.getBoundingClientRect().left + ',' + fab.getBoundingClientRect().top);
  }

  // ==================== 消息监听 ====================

  chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
    if (request.action === 'trigger-page-translate') {
      // 扩展页面（PDF viewer）走 chrome.runtime.sendMessage 广播，带 _targetTabId；
      // 核对避免多个 viewer 页同时进入选区模式
      if (request._targetTabId !== undefined) {
        try {
          chrome.tabs.getCurrent(function (tab) {
            if (!tab || tab.id !== request._targetTabId) {
              sendResponse({ success: false, skipped: true });
              return;
            }
            enterPickerMode();
            sendResponse({ success: true });
          });
          return true; // 异步响应
        } catch (e) {
          // 极少见：当前上下文无 tabs.getCurrent，直接放行
        }
      }
      enterPickerMode();
      sendResponse({ success: true });
      return true;
    }
    if (request.action === 'clear-page-translate-cache') {
      revertAll();
      sendResponse({ success: true });
      return true;
    }
    return false;
  });

  // ==================== 初始化 ====================

  function init() {
    if (!document.body) {
      setTimeout(init, 100);
      return;
    }
    // 检测当前是否为 PDF viewer 页面
    // PDF viewer 是图片选区翻译的主要场景，即使 showPageTranslateFab=false 也强制显示 FAB
    var isPdfViewer = location.protocol === 'chrome-extension:' &&
                      location.pathname.toLowerCase().indexOf('pdf-viewer.html') !== -1;

    // PDF viewer 页面给 body 加 overflow:hidden，防止出现双滚动条
    // （PDF.js viewer 的 #viewerContainer 自身有滚动，body 不应再滚动）
    if (isPdfViewer) {
      document.body.style.overflow = 'hidden';
      console.log(LOG_PREFIX, 'PDF viewer detected, body overflow set to hidden');
    }

    window.loadConfig().then(function (config) {
      if (config.showPageTranslateFab || isPdfViewer) {
        // PDF viewer 中延迟创建 FAB，等 PDF.js 完全渲染
        // （PDF.js 可能动态修改 DOM，延迟可避免 FAB 被覆盖）
        if (isPdfViewer) {
          setTimeout(function () {
            createFAB(config);
            console.log(LOG_PREFIX, 'FAB created (delayed for PDF viewer)');
          }, 1000);
        } else {
          createFAB(config);
          console.log(LOG_PREFIX, 'Initialized with FAB');
        }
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