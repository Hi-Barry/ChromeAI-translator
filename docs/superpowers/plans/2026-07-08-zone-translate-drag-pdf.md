# 区域选择翻译 + 拖动缩放 + PDF.js 集成 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用区域选择翻译替换一键全文翻译；让 FAB 和翻译弹窗可拖动、可 8 边/角缩放；集成 PDF.js 实现扩展内 PDF 选文翻译。

**Architecture:** 三阶段顺序构建。阶段 1 重写 `page-translate.js` 为 AdGuard 式 hover→click 选区翻译，删除旧全文翻译逻辑。阶段 2 给 FAB 和 `content.js` 的弹窗加拖动 + 8 handle 缩放，位置/尺寸持久化到 `chrome.storage.sync`。阶段 3 新增 `pdf-viewer.html` 扩展页用 pdfjs-dist 渲染 PDF，`background.js` 用 `chrome.tabs.onUpdated` 按 `.pdf` 后缀自动重定向，viewer 页注入 `content.js` 复用选文翻译。

**Tech Stack:** Vanilla JS（无构建步骤、无 ES module）、Chrome Extension MV3、`importScripts`/`<script src>`/`window.*` 全局、`chrome.storage.sync`、IndexedDB、pdfjs-dist legacy 构建。

## Global Constraints

- **无 ES module**：`export`/`import` 会破坏扩展。Service Worker 用 `importScripts('config.js')`，HTML 用 `<script src>`，跨脚本用 `window.*` 全局。
- **无构建步骤、无测试框架**：验证方式 = 在 `chrome://extensions` 加载未打包扩展 → 在真实页面手动验证每个验收点。每个任务末尾给出具体验证步骤。
- **MAIN world 注入函数必须自包含**：`chrome.scripting.executeScript` 序列化函数，不能引用闭包变量（见 `background.js:359` 的 `injectBuiltInTranslate` 模板）。
- **缓存键不含 mode 不算污染**：全文/选区翻译统一用 `{原文文本 → 译文文本}` 作键（Map + IndexedDB 已是此结构，阶段 1 保留）。
- **版本**：当前 `manifest.json` version `1.6.0`；本计划完成后建议升 `2.0.0`（破坏性变更：移除一键全文翻译）。
- **分支**：在 `main` 上工作；每个任务一个 commit，commit message 用 `feat/fix/refactor/docs` 前缀，匹配现有 `git log` 风格。
- **样式约束**：所有注入页面的 CSS 用 `!important` + 极高 `z-index: 2147483647`，避免被宿主页覆盖（见现有 `page-translate.css`/`translator-popup.css` 约定）。
- **`AGENTS.md` 是权威知识库**：完成后需同步更新其中"File Changes""Where to Look""Conventions"等章节。

---

## File Structure

| 文件 | 阶段 | 职责 |
|------|------|------|
| `page-translate.js` | 1, 2 | 阶段1: 选区翻译引擎（picker 模式、单块翻译、×取消）。阶段2: FAB 拖动+位置记忆 |
| `page-translate.css` | 1 | 选区覆盖层、译文淡背景、×按钮样式 |
| `content.js` | 2 | 弹窗拖动 + 8 handle 缩放 + 位置/尺寸记忆 |
| `translator-popup.css` | 2 | 8 个 resize handle 样式 |
| `config.js` | 2, 3 | 新增 `fabPos`/`popupPos`/`popupWidth`/`popupHeight`/`autoInterceptPdf` 默认值 |
| `options.html` / `options.js` | 1, 2, 3 | 文案更新、弹窗高度滑块、PDF 自动拦截开关 |
| `background.js` | 1, 3 | 阶段1: 菜单改名。阶段3: `tabs.onUpdated` 自动重定向 + 右键"用 PDF 翻译器打开" |
| `manifest.json` | 1, 3 | 快捷键描述、`web_accessible_resources` |
| `vendor/pdfjs/pdf.min.js` | 3 | pdfjs-dist legacy 主文件（新增） |
| `vendor/pdfjs/pdf.worker.min.js` | 3 | pdfjs-dist worker（新增） |
| `pdf-viewer.html` | 3 | PDF 查看器页面骨架（新增） |
| `pdf-viewer.js` | 3 | PDF 加载、渲染、文本层、工具条、懒加载（新增） |
| `pdf-viewer.css` | 3 | 查看器样式（新增） |
| `AGENTS.md` | 全部 | 同步知识库 |

---

# 阶段 1：区域选择翻译

## Task 1.1: 选区翻译样式基础

**Files:**
- Modify: `page-translate.css`（全文替换 .ai-translation 段 + 新增覆盖层/×按钮）

**Interfaces:**
- Produces: CSS 类 `.ai-picker-overlay`、`.ai-translation-cancel`、改后的 `.ai-translation`，供 Task 1.2 的 JS 使用

- [ ] **Step 1: 替换 `.ai-translation` 样式并新增覆盖层/取消按钮样式**

打开 `page-translate.css`，将第 7-13 行的 `.ai-translation` 块替换为下面三段（保留文件其余部分：进度条、FAB 等不变）：

```css
/* ==================== 翻译行 ==================== */
.ai-translation {
  display: block !important;
  overflow-wrap: break-word !important;
  word-wrap: break-word !important;
  position: relative !important;
  background: rgba(102, 126, 234, 0.08) !important;
  border-left: 3px solid rgba(102, 126, 234, 0.4) !important;
  padding: 6px 10px !important;
  margin-top: 4px !important;
  border-radius: 2px !important;
}

/* ==================== 单段译文取消按钮 ==================== */
.ai-translation-cancel {
  position: absolute !important;
  top: 2px !important;
  right: 2px !important;
  width: 18px !important;
  height: 18px !important;
  border: none !important;
  border-radius: 50% !important;
  background: rgba(0, 0, 0, 0.35) !important;
  color: #fff !important;
  font-size: 12px !important;
  line-height: 1 !important;
  cursor: pointer !important;
  display: none !important;
  align-items: center !important;
  justify-content: center !important;
  padding: 0 !important;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif !important;
  z-index: 1 !important;
  user-select: none !important;
}

.ai-translation:hover .ai-translation-cancel {
  display: flex !important;
}

.ai-translation-cancel:hover {
  background: rgba(220, 53, 69, 0.85) !important;
  transform: scale(1.15) !important;
}

/* ==================== 选区模式覆盖层 ==================== */
.ai-picker-overlay {
  position: absolute !important;
  border: 2px solid #667eea !important;
  background: rgba(102, 126, 234, 0.12) !important;
  border-radius: 4px !important;
  pointer-events: none !important;
  z-index: 2147483646 !important;
  transition: all 0.05s ease-out !important;
  box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.15) !important;
}
```

- [ ] **Step 2: 验证**

在 `chrome://extensions` 重新加载扩展（此时无功能变化，仅样式）。打开任意有 `<p>` 的页面，DevTools Console 执行：
```js
let d=document.createElement('div'); d.className='ai-translation'; d.textContent='测试译文'; document.querySelector('p').after(d);
```
预期：插入的 div 带淡紫背景 + 左侧蓝边框；鼠标悬停时右上角显示 ×（此时 × 还无功能，Task 1.2 加）。Console 执行 `d.remove()` 清理。

- [ ] **Step 3: Commit**

```bash
git add page-translate.css
git commit -m "feat(page-translate): add picker overlay and translation cancel button styles"
```

---

## Task 1.2: 重写 page-translate.js 为选区翻译

**Files:**
- Modify: `page-translate.js`（大幅重写：删除全文翻译函数，新增 picker 模式）

**Interfaces:**
- Consumes: `window.loadConfig`、`window.getEffectiveMode`、`window.TRANSLATION_MODE`（来自 `config.js`）；`chrome.runtime.sendMessage({action:'translate'})`（来自 `background.js`）
- Produces: 全局行为——FAB 单击调 `enterTranslatePicker()`；消息 `trigger-page-translate` 触发 `enterTranslatePicker()`；`.ai-translation` 节点带 `.ai-translation-cancel` 子元素；`clear-page-translate-cache` 消息调 `revertAll()`

- [ ] **Step 1: 用下面的完整内容替换 `page-translate.js`**

```javascript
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
  var LOG_PREFIX = '[AI Translator][Page]';
  var MIN_TEXT_LENGTH = 2;
  // 可翻译块候选标签
  var PICKABLE_TAGS = ['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TD', 'TH', 'BLOCKQUOTE', 'PRE', 'DIV'];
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
    if (el.offsetParent === null && el.tagName !== 'BODY') return false;
    try {
      var style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden';
    } catch (_) {
      return true;
    }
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
    var re = /[.!?](?=\s+[A-Z0-9"'])/g;
    var chunks = [];
    var prev = 0;
    var match;
    while ((match = re.exec(text)) !== null) {
      chunks.push(text.slice(prev, match.index + 1).trim());
      prev = match.index + 1;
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
    return results.join('');
  }

  // ==================== 单块翻译 ====================

  /**
   * 翻译单个区块：Map → IndexedDB → API，命中即插入，否则翻译后插入并写缓存
   */
  async function translateSingleBlock(blockEl) {
    var text = blockEl.textContent.trim();
    if (text.length < MIN_TEXT_LENGTH) return;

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
    insertTranslation(blockEl, translation);
    dbSet(text, translation);
  }

  // ==================== 插入 + 取消 ====================

  function insertTranslation(blockEl, translation) {
    var tag = blockEl.tagName;
    var wrapper;

    if (tag === 'LI') {
      wrapper = document.createElement('li');
    } else if (tag === 'TD' || tag === 'TH') {
      wrapper = document.createElement('div');
    } else {
      wrapper = document.createElement('div');
    }

    wrapper.className = 'ai-translation';
    wrapper.textContent = translation;
    wrapper.setAttribute('data-ai-is-translation', 'true');
    blockEl.setAttribute('data-ai-translated', 'true');

    // 取消按钮
    var cancelBtn = document.createElement('span');
    cancelBtn.className = 'ai-translation-cancel';
    cancelBtn.textContent = '\u00D7';
    cancelBtn.setAttribute('title', '取消此段译文');
    cancelBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      wrapper.remove();
      blockEl.removeAttribute('data-ai-translated');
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
    document.body.appendChild(overlay);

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
    // 排除交互元素内部
    if (el.closest(INTERACTIVE_SELECTOR)) return null;

    // 向上找最近的候选块
    var node = el;
    while (node && node !== document.body) {
      if (PICKABLE_TAGS.indexOf(node.tagName) !== -1 &&
          isVisible(node) &&
          !node.hasAttribute('data-ai-translated') &&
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

  function onPickerClick(e) {
    if (!pickerActive) return;
    e.preventDefault();
    e.stopPropagation();
    // 立即停止冒泡，避免触发页面原有点击

    var target = currentPick;
    if (target) {
      translateSingleBlock(target).catch(function (err) {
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
      originals[j].removeAttribute('data-ai-translated');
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
    document.body.appendChild(toast);

    toastTimer = setTimeout(function () {
      if (toast.parentNode) toast.remove();
      toastTimer = null;
    }, 5000);
  }

  // ==================== FAB ====================

  function createFAB() {
    if (fabDismissed) return;
    var existingFab = document.querySelector('.ai-translate-fab');
    if (existingFab) return;

    var fab = document.createElement('div');
    fab.className = 'ai-translate-fab';
    fab.textContent = '译';
    fab.setAttribute('title', '选区翻译');

    fab.addEventListener('click', function (e) {
      e.stopPropagation();
      enterPickerMode();
    });

    var closeBtn = document.createElement('span');
    closeBtn.className = 'ai-translate-fab-close';
    closeBtn.textContent = '\u00D7';
    closeBtn.setAttribute('title', '隐藏此按钮（刷新后重新显示）');
    closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      fabDismissed = true;
      fab.remove();
    });
    fab.appendChild(closeBtn);

    document.body.appendChild(fab);
    console.log(LOG_PREFIX, 'FAB created');
  }

  // ==================== 消息监听 ====================

  chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
    if (request.action === 'trigger-page-translate') {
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
```

- [ ] **Step 2: 验证**

1. `chrome://extensions` 重新加载扩展。
2. 打开 `https://news.ycombinator.com/`（或任意有 `<p>`/`<span class="titleline"><a>` 的页面）。
3. 确认右下角 FAB 显示「译」。
4. 单击 FAB → 底部出现 toast「点击要翻译的区块，按 Esc 退出」。
5. 鼠标悬停页面区块 → 蓝色高亮覆盖层跟随鼠标，其余区域变暗。
6. 悬停链接/按钮 → 不高亮（被排除）。
7. 单击一个段落 → 该段下方出现带淡背景的译文，右上角悬停可见 ×；覆盖层消失，退出选取模式。
8. 鼠标悬停译文 → 显示 × → 点击 × → 译文移除。
9. 再次单击 FAB → 选取模式再次进入。
10. 选取模式下按 Esc → 退出，覆盖层消失。
11. 选取模式下点击页面空白 → 退出。
12. DevTools Console 应有 `[AI Translator][Page] Picker mode entered/exited` 日志，无报错。

- [ ] **Step 3: Commit**

```bash
git add page-translate.js
git commit -m "feat(page-translate): replace full-page translate with zone-select picker mode"
```

---

## Task 1.3: 更新右键菜单、快捷键描述与设置页文案

**Files:**
- Modify: `background.js:624-630`（菜单标题）、`background.js:643-655`（快捷键注释，消息名不变）
- Modify: `manifest.json:46-51`（command 描述）
- Modify: `options.html:146-150`（FAB 复选框文案 + 清除缓存按钮文案）
- Modify: `options.js:382`（toast 文案）

**Interfaces:**
- Consumes: 现有 `trigger-page-translate` 消息（语义改为进入选取，消息名不变以保持兼容）
- Produces: 右键菜单显示「🌐 选区翻译」；快捷键描述「进入选区翻译」

- [ ] **Step 1: 改 `background.js` 右键菜单标题**

`background.js:627` 把 `'🌐 翻译此页'` 改为：

```javascript
    title: '🌐 选区翻译',
```

同时把 `background.js:623` 注释改为 `// 创建「选区翻译」右键菜单`。

- [ ] **Step 2: 改 `manifest.json` 快捷键描述**

`manifest.json:49` 把 `"description": "触发翻译"` 改为：

```json
      "description": "进入选区翻译"
```

- [ ] **Step 3: 改 `options.html` 文案**

`options.html:147` 把「显示全文翻译悬浮按钮」改为「显示翻译悬浮按钮」：

```html
              <span>显示翻译悬浮按钮</span>
```

`options.html:150` 把「清除全文翻译缓存」改为「清除选区翻译缓存」：

```html
          <button id="clearFabCacheBtn" class="btn btn-ghost btn-sm">清除选区翻译缓存</button>
```

`options.html:159` 把「翻译选中文本」改为「进入选区翻译」：

```html
            <span>进入选区翻译</span>
```

- [ ] **Step 4: 改 `options.js` toast 文案**

`options.js:382` 把 `'已清除 ' + count + ' 个标签页的全文翻译缓存'` 改为：

```javascript
    toast('已清除 ' + count + ' 个标签页的选区翻译缓存', 'success');
```

`options.js:387` 把 `'清除全文翻译缓存'` 改为 `'清除选区翻译缓存'`。

- [ ] **Step 5: 验证**

1. 重新加载扩展。
2. 任意页面右键 → 菜单显示「🌐 选区翻译」。
3. 设置页 → 界面设置区显示「显示翻译悬浮按钮」+「清除选区翻译缓存」按钮。
4. 快捷键区显示「Ctrl+Shift+T 进入选区翻译」。
5. 右键页面 → 选区翻译 → 进入选取模式（同 FAB 单击效果）。
6. 按 `Ctrl+Shift+T` → 进入选取模式（消息名 `trigger-page-translate` 不变，`page-translate.js` 已处理）。

- [ ] **Step 6: Commit**

```bash
git add background.js manifest.json options.html options.js
git commit -m "feat: rename context menu/shortcut to '选区翻译' and update options copy"
```

---

# 阶段 2：FAB/弹窗拖动 + 8 边/角缩放

## Task 2.1: config.js 新增位置/尺寸默认值 + options 弹窗高度滑块

**Files:**
- Modify: `config.js:27-47`（DEFAULT_CONFIG 新增字段）
- Modify: `options.html:128-131`（弹窗宽度滑块后加高度滑块）
- Modify: `options.js:14-20`（DOM 引用）、`options.js:288-296`（loadSettings）、`options.js:317-322`（saveSettings）、`options.js:356-358`（range preview）

**Interfaces:**
- Produces: `DEFAULT_CONFIG.fabPos`（`null`）、`DEFAULT_CONFIG.popupPos`（`null`）、`DEFAULT_CONFIG.popupHeight`（`200`）；options 持久化 `popupHeight`

- [ ] **Step 1: 改 `config.js` DEFAULT_CONFIG**

`config.js:40` 在 `popupWidth: 280,` 后新增 `popupHeight`，并在 `showPageTranslateFab` 前新增位置字段。把 `config.js:39-46` 替换为：

```javascript
  // 翻译弹窗宽度（px）
  popupWidth: 280,
  // 翻译弹窗高度（px）— 阶段2新增，0 = 自适应内容
  popupHeight: 0,
  // 翻译弹窗边框颜色（默认与翻译文字颜色一致#1a365d）
  popupBorderColor: '#1a365d',
  // 翻译弹窗边框宽度（px）
  popupBorderWidth: 2,
  // FAB 位置 {x,y}（px，相对视口左上）— null = 默认右下 24/24
  fabPos: null,
  // 翻译弹窗位置 {x,y}（px，相对视口左上）— null = 跟随选中位置
  popupPos: null,
  // 全文翻译悬浮按钮
  showPageTranslateFab: false
```

- [ ] **Step 2: 改 `options.html` 加高度滑块**

`options.html:128-131`（弹窗宽度 form-group）后新增一个 form-group：

```html
            <div class="form-group">
              <label for="popupHeight">弹窗高度 <span class="range-label" id="popupHeightValue">0px</span></label>
              <input type="range" id="popupHeight" min="0" max="600" step="20" value="0">
            </div>
```

`options.html` 快捷键区说明里 0 = 自适应可在 hint 里加一句（可选）。在「弹窗高度」form-group 后面已有「边框宽度」form-group，保持顺序。

- [ ] **Step 3: 改 `options.js` DOM 引用**

`options.js:16`（`popupWidthValue` 行后）新增：

```javascript
  popupHeight: document.getElementById('popupHeight'),
  popupHeightValue: document.getElementById('popupHeightValue'),
```

- [ ] **Step 4: 改 `options.js` loadSettings**

`options.js:290-291`（popupWidth 设置后）新增高度加载：

```javascript
    dom.popupHeight.value = config.popupHeight !== undefined ? config.popupHeight : DEFAULT_CONFIG.popupHeight;
    dom.popupHeightValue.textContent = (config.popupHeight !== undefined ? config.popupHeight : DEFAULT_CONFIG.popupHeight) + 'px';
```

- [ ] **Step 5: 改 `options.js` saveSettings**

`options.js:318`（`popupWidth: parseInt(...)` 后）新增：

```javascript
    popupHeight: parseInt(dom.popupHeight.value, 10),
```

- [ ] **Step 6: 改 `options.js` bindRangePreviews**

`options.js:356-358`（popupWidth input 监听后）新增：

```javascript
  dom.popupHeight.addEventListener('input', () => {
    dom.popupHeightValue.textContent = dom.popupHeight.value + 'px';
  });
```

- [ ] **Step 7: 验证**

1. 重新加载扩展，打开设置页。
2. 「界面设置」区出现「弹窗高度」滑块（0-600，步进 20）。
3. 拖动高度滑块 → 数值实时显示。
4. 点「保存设置」→ 重开设置页 → 高度值保持。
5. DevTools Application → Storage → Sync → `chrome.storage.sync` 应有 `popupHeight` 键。

- [ ] **Step 8: Commit**

```bash
git add config.js options.html options.js
git commit -m "feat(config): add fabPos/popupPos/popupHeight defaults and height slider in options"
```

---

## Task 2.2: FAB 拖动 + 位置记忆

**Files:**
- Modify: `page-translate.js`（FAB 创建函数 + 新增拖动逻辑 + init 读取位置）

**Interfaces:**
- Consumes: `chrome.storage.sync` 的 `fabPos`；`window.DEFAULT_CONFIG`（来自 `config.js`）
- Produces: FAB 可拖动；位置存 `fabPos`；单击/拖动按位移 < 5px 且时长 < 300ms 区分

- [ ] **Step 1: 改 `page-translate.js` 的 `createFAB` 函数**

把 Task 1.2 中 `createFAB` 函数整体替换为：

```javascript
  function createFAB() {
    if (fabDismissed) return;
    var existingFab = document.querySelector('.ai-translate-fab');
    if (existingFab) return;

    var fab = document.createElement('div');
    fab.className = 'ai-translate-fab';
    fab.textContent = '译';
    fab.setAttribute('title', '选区翻译（拖动可移动位置）');

    // 拖动 vs 点击判定
    var mouseDownX = 0, mouseDownY = 0, mouseDownTime = 0, isDragging = false, moved = false;

    fab.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      if (e.target === closeBtn) return; // × 按钮自己处理
      mouseDownX = e.clientX;
      mouseDownY = e.clientY;
      mouseDownTime = Date.now();
      isDragging = true;
      moved = false;
      e.preventDefault();
    });

    document.addEventListener('mousemove', function (e) {
      if (!isDragging) return;
      var dx = e.clientX - mouseDownX;
      var dy = e.clientY - mouseDownY;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) moved = true;
      if (moved) {
        var rect = fab.getBoundingClientRect();
        var newX = e.clientX - rect.width / 2;
        var newY = e.clientY - rect.height / 2;
        // clamp 到视口
        newX = Math.max(4, Math.min(window.innerWidth - rect.width - 4, newX));
        newY = Math.max(4, Math.min(window.innerHeight - rect.height - 4, newY));
        fab.style.left = newX + 'px';
        fab.style.top = newY + 'px';
        fab.style.right = 'auto';
        fab.style.bottom = 'auto';
        fab.style.cursor = 'grabbing';
      }
    });

    fab.addEventListener('mouseup', function (e) {
      if (!isDragging) return;
      isDragging = false;
      fab.style.cursor = '';
      var elapsed = Date.now() - mouseDownTime;
      if (!moved && elapsed < 300) {
        // 视为点击
        e.stopPropagation();
        enterPickerMode();
      } else if (moved) {
        // 保存位置
        var rect = fab.getBoundingClientRect();
        chrome.storage.sync.set({ fabPos: { x: Math.round(rect.left), y: Math.round(rect.top) } });
      }
    });

    var closeBtn = document.createElement('span');
    closeBtn.className = 'ai-translate-fab-close';
    closeBtn.textContent = '\u00D7';
    closeBtn.setAttribute('title', '隐藏此按钮（刷新后重新显示）');
    closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      fabDismissed = true;
      fab.remove();
    });
    fab.appendChild(closeBtn);

    // 应用保存的位置
    window.loadConfig().then(function (config) {
      if (config.fabPos && typeof config.fabPos.x === 'number') {
        var w = fab.offsetWidth, h = fab.offsetHeight;
        var x = Math.max(4, Math.min(window.innerWidth - w - 4, config.fabPos.x));
        var y = Math.max(4, Math.min(window.innerHeight - h - 4, config.fabPos.y));
        fab.style.left = x + 'px';
        fab.style.top = y + 'px';
        fab.style.right = 'auto';
        fab.style.bottom = 'auto';
      }
    }).catch(function () {});

    document.body.appendChild(fab);
    console.log(LOG_PREFIX, 'FAB created');
  }
```

- [ ] **Step 2: 验证**

1. 重新加载扩展，打开任意页面。
2. FAB 出现在右下角默认位置。
3. 按住 FAB 拖动到左上角 → FAB 跟随移动，拖动时 cursor 变 grabbing。
4. 松手 → FAB 停在新位置。
5. 刷新页面 → FAB 仍在新位置（位置已持久化）。
6. 短按 FAB（不移动）→ 进入选取模式（toast 出现），未误触发拖动。
7. 拖动 FAB → 不应进入选取模式。
8. DevTools Application → Storage → Sync → 有 `fabPos` 键。
9. FAB 不超出视口边界（拖到屏幕边缘被 clamp）。

- [ ] **Step 3: Commit**

```bash
git add page-translate.js
git commit -m "feat(fab): make FAB draggable with persisted position"
```

---

## Task 2.3: 弹窗拖动 + 8 边/角缩放（content.js）

**Files:**
- Modify: `content.js:139-180`（删除旧 resize 逻辑）、`content.js:72-100`（loadUIConfig 加载新字段）、`content.js:120-137`（storage onChanged）、`content.js:338-434`（createTranslatorPopup）
- Modify: `translator-popup.css:124-156`（删除旧 handle 样式，新增 8 handle 样式）

**Interfaces:**
- Consumes: `chrome.storage.sync` 的 `popupPos`/`popupWidth`/`popupHeight`；`DEFAULT_CONFIG`
- Produces: 弹窗可任意位置拖动、8 边/角缩放、位置/尺寸持久化

- [ ] **Step 1: 删除 `content.js` 旧 resize 逻辑**

删除 `content.js:139-180`（从 `// ==================== 拖拽调整宽度 ====================` 注释到 `handleResizeMouseUp` 函数结束的整段）。

- [ ] **Step 2: 改 `content.js` loadUIConfig 加载新字段**

把 `content.js:82-100` 的 `loadUIConfig` 函数替换为：

```javascript
  async function loadUIConfig() {
    try {
      const result = await chrome.storage.sync.get({
        fontSize: DEFAULT_CONFIG.fontSize,
        popupWidth: DEFAULT_CONFIG.popupWidth,
        popupHeight: DEFAULT_CONFIG.popupHeight,
        popupBorderColor: DEFAULT_CONFIG.popupBorderColor,
        popupBorderWidth: DEFAULT_CONFIG.popupBorderWidth,
        popupPos: DEFAULT_CONFIG.popupPos
      });
      userConfig.fontSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, result.fontSize));
      userConfig.popupWidth = Math.max(MIN_POPUP_WIDTH, Math.min(MAX_POPUP_WIDTH, result.popupWidth));
      userConfig.popupHeight = result.popupHeight || 0;
      userConfig.popupBorderColor = result.popupBorderColor || DEFAULT_CONFIG.popupBorderColor;
      userConfig.popupBorderWidth = result.popupBorderWidth || DEFAULT_CONFIG.popupBorderWidth;
      userConfig.popupPos = result.popupPos || null;
      applyPopupStyles();
    } catch (e) {
      console.error('[AI Translator] Failed to load UI config:', e);
    }
  }
```

- [ ] **Step 3: 改 `content.js` storage onChanged**

把 `content.js:120-137` 的 `chrome.storage.onChanged.addListener` 替换为：

```javascript
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') {
      if (changes.fontSize) {
        userConfig.fontSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, changes.fontSize.newValue));
      }
      if (changes.popupWidth) {
        userConfig.popupWidth = Math.max(MIN_POPUP_WIDTH, Math.min(MAX_POPUP_WIDTH, changes.popupWidth.newValue));
      }
      if (changes.popupHeight) {
        userConfig.popupHeight = changes.popupHeight.newValue || 0;
      }
      if (changes.popupBorderColor) {
        userConfig.popupBorderColor = changes.popupBorderColor.newValue;
      }
      if (changes.popupBorderWidth) {
        userConfig.popupBorderWidth = changes.popupBorderWidth.newValue;
      }
      if (changes.popupPos) {
        userConfig.popupPos = changes.popupPos.newValue || null;
      }
      applyPopupStyles();
    }
  });
```

- [ ] **Step 4: 在 `content.js` userConfig 声明处加字段**

`content.js:30-35` 的 `userConfig` 对象替换为：

```javascript
  let userConfig = {
    fontSize: DEFAULT_CONFIG.fontSize,
    popupWidth: DEFAULT_CONFIG.popupWidth,
    popupHeight: DEFAULT_CONFIG.popupHeight,
    popupPos: DEFAULT_CONFIG.popupPos,
    popupBorderColor: DEFAULT_CONFIG.popupBorderColor,
    popupBorderWidth: DEFAULT_CONFIG.popupBorderWidth
  };
```

- [ ] **Step 5: 在 `content.js` 尺寸常量后加拖动常量**

`content.js:76-78`（MAX_FONT_SIZE 后）新增：

```javascript
  const MIN_POPUP_HEIGHT = 120;
  const MAX_POPUP_HEIGHT = 600;
  const DRAG_THRESHOLD = 5; // 位移小于此值视为点击
```

- [ ] **Step 6: 新增拖动 + 8 handle 逻辑函数**

在 `content.js` 删除旧 resize 的位置（现 Step 1 删除后的空位）插入下面整段：

```javascript
  // ==================== 弹窗拖动 + 8 边/角缩放 ====================
  let popupDragState = null; // {mode: 'move'|'resize', edge, startX, startY, startLeft, startTop, startW, startH, moved}

  function applyClampedPos(left, top, w, h) {
    const maxLeft = window.innerWidth - w - 2;
    const maxTop = window.innerHeight - h - 2;
    return {
      left: Math.max(2, Math.min(maxLeft, left)),
      top: Math.max(2, Math.min(maxTop, top))
    };
  }

  function handlePopupMouseDown(e) {
    const popup = document.getElementById('ai-translator-popup');
    if (!popup) return;
    // 点到 resize handle 由 handle 自己处理
    if (e.target.classList.contains('translator-resize-handle')) return;
    if (e.button !== 0) return;

    const rect = popup.getBoundingClientRect();
    popupDragState = {
      mode: 'move',
      startX: e.clientX,
      startY: e.clientY,
      startLeft: rect.left,
      startTop: rect.top,
      moved: false
    };
    e.preventDefault();
  }

  function handleResizeMouseDown(e) {
    if (e.button !== 0) return;
    const popup = document.getElementById('ai-translator-popup');
    if (!popup) return;
    const edge = e.target.dataset.edge;
    if (!edge) return;

    const rect = popup.getBoundingClientRect();
    popupDragState = {
      mode: 'resize',
      edge: edge,
      startX: e.clientX,
      startY: e.clientY,
      startLeft: rect.left,
      startTop: rect.top,
      startW: rect.width,
      startH: rect.height,
      moved: false
    };
    e.preventDefault();
    e.stopPropagation();
  }

  function handlePopupMouseMove(e) {
    if (!popupDragState) return;
    const popup = document.getElementById('ai-translator-popup');
    if (!popup) return;
    const dx = e.clientX - popupDragState.startX;
    const dy = e.clientY - popupDragState.startY;
    if (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD) {
      popupDragState.moved = true;
    }

    if (popupDragState.mode === 'move') {
      let newLeft = popupDragState.startLeft + dx;
      let newTop = popupDragState.startTop + dy;
      const w = popup.offsetWidth;
      const h = popup.offsetHeight;
      const clamped = applyClampedPos(newLeft, newTop, w, h);
      popup.style.left = clamped.left + 'px';
      popup.style.top = clamped.top + 'px';
      popup.style.right = 'auto';
      popup.style.bottom = 'auto';
    } else if (popupDragState.mode === 'resize') {
      const edge = popupDragState.edge;
      let newW = popupDragState.startW;
      let newH = popupDragState.startH;
      let newLeft = popupDragState.startLeft;
      let newTop = popupDragState.startTop;

      if (edge.indexOf('e') !== -1) newW = popupDragState.startW + dx;
      if (edge.indexOf('s') !== -1) newH = popupDragState.startH + dy;
      if (edge.indexOf('w') !== -1) { newW = popupDragState.startW - dx; newLeft = popupDragState.startLeft + dx; }
      if (edge.indexOf('n') !== -1) { newH = popupDragState.startH - dy; newTop = popupDragState.startTop + dy; }

      // 尺寸 clamp
      newW = Math.max(MIN_POPUP_WIDTH, Math.min(window.innerWidth * 0.9, newW));
      newH = Math.max(MIN_POPUP_HEIGHT, Math.min(window.innerHeight * 0.9, newH));
      // 西/北边收缩时不让 left/top 越界（保持右下角固定）
      if (edge.indexOf('w') !== -1) newLeft = popupDragState.startLeft + (popupDragState.startW - newW);
      if (edge.indexOf('n') !== -1) newTop = popupDragState.startTop + (popupDragState.startH - newH);

      const clamped = applyClampedPos(newLeft, newTop, newW, newH);
      popup.style.left = clamped.left + 'px';
      popup.style.top = clamped.top + 'px';
      popup.style.right = 'auto';
      popup.style.bottom = 'auto';
      popup.style.width = newW + 'px';
      if (newH > 0) popup.style.height = newH + 'px';
    }
  }

  function handlePopupMouseUp(e) {
    if (!popupDragState) return;
    const popup = document.getElementById('ai-translator-popup');
    const wasMoved = popupDragState.moved;
    const mode = popupDragState.mode;
    popupDragState = null;

    if (wasMoved && popup) {
      const rect = popup.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      chrome.storage.sync.set({
        popupPos: { x: Math.round(rect.left), y: Math.round(rect.top) },
        popupWidth: Math.max(MIN_POPUP_WIDTH, Math.min(MAX_POPUP_WIDTH, w)),
        popupHeight: mode === 'resize' ? Math.max(MIN_POPUP_HEIGHT, Math.min(MAX_POPUP_HEIGHT, h)) : userConfig.popupHeight
      });
    }
  }

  // 全局监听（document 上，因为鼠标可能移出弹窗）
  document.addEventListener('mousemove', handlePopupMouseMove);
  document.addEventListener('mouseup', handlePopupMouseUp);
```

- [ ] **Step 7: 改 `content.js` createTranslatorPopup**

把 `content.js:338-434` 的 `createTranslatorPopup` 函数整体替换为：

```javascript
  function createTranslatorPopup(originalText) {
    closeExistingPopup();

    const popup = document.createElement('div');
    popup.id = 'ai-translator-popup';
    popup.className = 'ai-translator-popup';
    popup.style.width = userConfig.popupWidth + 'px';
    if (userConfig.popupHeight && userConfig.popupHeight > 0) {
      popup.style.height = userConfig.popupHeight + 'px';
    }
    popup.style.borderColor = userConfig.popupBorderColor;
    popup.style.borderWidth = userConfig.popupBorderWidth + 'px';

    // 8 个 resize handle
    const edges = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
    let handlesHtml = '';
    for (const edge of edges) {
      handlesHtml += `<div class="translator-resize-handle" data-edge="${edge}"></div>`;
    }

    popup.innerHTML = `
      ${handlesHtml}
      <button class="translator-pin-btn" id="translator-pin-btn" title="固定弹窗">📌</button>
      <button class="translator-copy-btn" id="translator-copy-btn" title="复制翻译结果">📋</button>
      <div class="translator-text translated-text" style="font-size: ${userConfig.fontSize}px; line-height: 1.7; color: ${userConfig.popupBorderColor};">正在翻译...</div>
    `;

    document.body.appendChild(popup);
    currentPopup = popup;

    // 应用保存的位置
    if (userConfig.popupPos && typeof userConfig.popupPos.x === 'number') {
      const w = popup.offsetWidth, h = popup.offsetHeight;
      const clamped = applyClampedPos(userConfig.popupPos.x, userConfig.popupPos.y, w, h);
      popup.style.left = clamped.left + 'px';
      popup.style.top = clamped.top + 'px';
      popup.style.right = 'auto';
      popup.style.bottom = 'auto';
    } else {
      // 默认右上角（CSS 默认 top:12 right:12）
    }

    // 8 秒加载超时提示
    loadingTimer = setTimeout(() => {
      const textEl = popup.querySelector('.translated-text');
      if (textEl && textEl.textContent === '正在翻译...') {
        textEl.innerHTML = '⏳ 翻译耗时较长，请耐心等待...';
      }
    }, 8000);

    // resize handle 事件
    popup.querySelectorAll('.translator-resize-handle').forEach(h => {
      h.addEventListener('mousedown', handleResizeMouseDown);
    });

    // 弹窗本身 mousedown 启动拖动
    popup.addEventListener('mousedown', handlePopupMouseDown);

    // 固定按钮
    const pinBtn = popup.querySelector('#translator-pin-btn');
    if (pinBtn) {
      pinBtn.addEventListener('mousedown', e => e.stopPropagation());
      if (isPinned) {
        pinBtn.classList.add('pinned');
        pinBtn.title = '取消固定';
      }
      pinBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        isPinned = !isPinned;
        pinBtn.classList.toggle('pinned');
        pinBtn.textContent = isPinned ? '📍' : '📌';
        pinBtn.title = isPinned ? '取消固定' : '固定弹窗';
      });
    }

    // 复制按钮
    const copyBtn = popup.querySelector('#translator-copy-btn');
    if (copyBtn) {
      copyBtn.addEventListener('mousedown', e => e.stopPropagation());
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const textEl = popup.querySelector('.translated-text');
        if (textEl) {
          navigator.clipboard.writeText(textEl.textContent).then(() => {
            copyBtn.textContent = '✓';
            copyBtn.classList.add('copied');
            setTimeout(() => {
              copyBtn.textContent = '📋';
              copyBtn.classList.remove('copied');
            }, 1200);
          }).catch(() => {
            const text = textEl.textContent;
            const blob = new Blob([text], { type: 'text/plain' });
            navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]).then(() => {
              copyBtn.textContent = '✓';
              copyBtn.classList.add('copied');
              setTimeout(() => {
                copyBtn.textContent = '📋';
                copyBtn.classList.remove('copied');
              }, 1200);
            }).catch(() => {
              const range = document.createRange();
              range.selectNodeContents(textEl);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
              document.execCommand('copy');
              sel.removeAllRanges();
              copyBtn.textContent = '✓';
              setTimeout(() => { copyBtn.textContent = '📋'; }, 1200);
            });
          });
        }
      });
    }

    document.addEventListener('click', handleOutsideClick);
    return popup;
  }
```

- [ ] **Step 8: 改 `translator-popup.css` 替换 handle 样式**

把 `translator-popup.css:124-156`（旧 `.translator-resize-handle` 整段含 `::after` 和 hover）替换为：

```css
/* ==================== 8 边/角缩放 handle ==================== */
.ai-translator-popup .translator-resize-handle {
  position: absolute;
  z-index: 3;
  background: transparent;
}

/* 4 边 */
.ai-translator-popup .translator-resize-handle[data-edge="n"] {
  top: -3px; left: 8px; right: 8px; height: 6px; cursor: n-resize;
}
.ai-translator-popup .translator-resize-handle[data-edge="s"] {
  bottom: -3px; left: 8px; right: 8px; height: 6px; cursor: s-resize;
}
.ai-translator-popup .translator-resize-handle[data-edge="e"] {
  right: -3px; top: 8px; bottom: 8px; width: 6px; cursor: e-resize;
}
.ai-translator-popup .translator-resize-handle[data-edge="w"] {
  left: -3px; top: 8px; bottom: 8px; width: 6px; cursor: w-resize;
}

/* 4 角 */
.ai-translator-popup .translator-resize-handle[data-edge="ne"] {
  top: -3px; right: -3px; width: 12px; height: 12px; cursor: ne-resize;
}
.ai-translator-popup .translator-resize-handle[data-edge="nw"] {
  top: -3px; left: -3px; width: 12px; height: 12px; cursor: nw-resize;
}
.ai-translator-popup .translator-resize-handle[data-edge="se"] {
  bottom: -3px; right: -3px; width: 12px; height: 12px; cursor: se-resize;
}
.ai-translator-popup .translator-resize-handle[data-edge="sw"] {
  bottom: -3px; left: -3px; width: 12px; height: 12px; cursor: sw-resize;
}

.ai-translator-popup .translator-resize-handle:hover {
  background: rgba(102, 126, 234, 0.3);
}
```

- [ ] **Step 9: 验证**

1. 重新加载扩展，打开任意页面选中文本（出现选择图标 📖 → 点它弹窗）。
2. 弹窗出现。按住弹窗任意非按钮区拖动 → 弹窗移动，不超出视口。
3. 松手 → 位置保存；选另一段文本 → 新弹窗在保存位置。
4. 拖动弹窗右下角（se handle）→ 宽高同时变；拖动右边（e handle）→ 只变宽；拖动上边（n handle）→ 高度变且顶边固定下边移动；拖动左上角（nw handle）→ 宽高变且右下角固定。
5. 缩放到极小 → 被 clamp 到最小尺寸（200×120）。
6. 设置页改弹窗宽度滑块 → 保存 → 新弹窗用新宽度。
7. 复制按钮、固定按钮点击仍正常（mousedown stopPropagation 防误拖）。
8. DevTools 无报错；`chrome.storage.sync` 有 `popupPos`/`popupWidth`/`popupHeight`。

- [ ] **Step 10: Commit**

```bash
git add content.js translator-popup.css
git commit -m "feat(popup): draggable anywhere + 8-edge/corner resize with persisted geometry"
```

---

# 阶段 3：PDF.js 集成

## Task 3.1: 引入 pdfjs-dist vendor 文件

**Files:**
- Create: `vendor/pdfjs/pdf.min.js`
- Create: `vendor/pdfjs/pdf.worker.min.js`

**Interfaces:**
- Produces: `vendor/pdfjs/pdf.min.js` 暴露全局 `pdfjsLib`；worker 由 `pdf.worker.min.js` 提供

- [ ] **Step 1: 创建 vendor 目录并下载 pdfjs-dist legacy 构建**

```bash
mkdir -p vendor/pdfjs
cd /tmp/opencode
rm -rf pdfjs-tmp && mkdir pdfjs-tmp
cd pdfjs-tmp
npm init -y >/dev/null 2>&1
npm install pdfjs-dist@4.7.76 >/dev/null 2>&1
cp node_modules/pdfjs-dist/legacy/build/pdf.min.mjs /home/admin/projects/ChromeAI-translator/vendor/pdfjs/pdf.min.mjs
cp node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs /home/admin/projects/ChromeAI-translator/vendor/pdfjs/pdf.worker.min.mjs
ls -la /home/admin/projects/ChromeAI-translator/vendor/pdfjs/
```

说明：pdfjs-dist v4+ 产物是 `.mjs`（ES module）。viewer 页用 `<script type="module">` 加载。若上述 npm 路径不存在，先 `ls node_modules/pdfjs-dist/legacy/build/` 确认实际文件名（可能是 `pdf.min.mjs` 或 `pdf.mjs`），按实际名复制。版本固定 `4.7.76` 以保证 worker 与主文件匹配。

- [ ] **Step 2: 验证文件就位**

```bash
ls -la vendor/pdfjs/
```
预期看到 `pdf.min.mjs` 和 `pdf.worker.min.mjs`（各约 200-400KB）。

- [ ] **Step 3: Commit**

```bash
git add vendor/pdfjs/
git commit -m "feat(pdf): vendor pdfjs-dist 4.7.76 legacy build"
```

---

## Task 3.2: 创建 PDF 查看器页面

**Files:**
- Create: `pdf-viewer.html`
- Create: `pdf-viewer.css`
- Create: `pdf-viewer.js`

**Interfaces:**
- Consumes: `vendor/pdfjs/pdf.min.mjs`（全局 `pdfjsLib`）；`config.js`（`window.loadConfig`/`mapToBuiltInAILanguage`）；`content.js`（选文翻译弹窗，复用）；URL 查询参数 `?file=<encoded URL>`
- Produces: 扩展页 `pdf-viewer.html`，渲染 PDF + 文本层 + 工具条；选文触发现有翻译弹窗

- [ ] **Step 1: 创建 `pdf-viewer.html`**

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>AI 翻译助手 - PDF 查看器</title>
  <link rel="stylesheet" href="pdf-viewer.css">
  <link rel="stylesheet" href="translator-popup.css">
  <script src="config.js"></script>
</head>
<body>
  <div class="pdf-toolbar">
    <button id="prevPage" title="上一页">‹</button>
    <span class="pdf-page-info">
      <input id="pageInput" type="number" min="1" value="1">
      / <span id="pageCount">--</span>
    </span>
    <button id="nextPage" title="下一页">›</button>
    <span class="pdf-spacer"></span>
    <button id="zoomOut" title="缩小">−</button>
    <span id="zoomLevel">100%</span>
    <button id="zoomIn" title="放大">+</button>
    <button id="fitWidth" title="页宽适配">⇔</button>
  </div>
  <div id="pdfContainer" class="pdf-container"></div>
  <div id="pdfLoading" class="pdf-loading">正在加载 PDF...</div>
  <div id="pdfError" class="pdf-error" hidden></div>

  <script type="module" src="pdf-viewer.js"></script>
  <script src="content.js"></script>
</body>
</html>
```

- [ ] **Step 2: 创建 `pdf-viewer.css`**

```css
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; background: #404040; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }

.pdf-toolbar {
  position: fixed; top: 0; left: 0; right: 0; height: 44px;
  background: #2d2d2d; color: #ddd; display: flex; align-items: center;
  padding: 0 12px; gap: 8px; z-index: 100;
  box-shadow: 0 1px 4px rgba(0,0,0,0.4);
}
.pdf-toolbar button {
  background: #3d3d3d; color: #ddd; border: none; border-radius: 4px;
  padding: 4px 10px; cursor: pointer; font-size: 16px; line-height: 1;
}
.pdf-toolbar button:hover { background: #4d4d4d; }
.pdf-page-info { display: flex; align-items: center; gap: 4px; font-size: 13px; }
.pdf-page-info input { width: 48px; text-align: center; background: #3d3d3d; color: #ddd; border: 1px solid #555; border-radius: 3px; padding: 2px 4px; font-size: 13px; }
.pdf-spacer { flex: 1; }
#zoomLevel { font-size: 13px; min-width: 44px; text-align: center; }

.pdf-container {
  margin-top: 44px; padding: 16px 0; overflow: auto; height: calc(100vh - 44px);
  display: flex; flex-direction: column; align-items: center; gap: 16px;
}
.pdf-page-wrapper { position: relative; box-shadow: 0 2px 12px rgba(0,0,0,0.5); }
.pdf-page-wrapper canvas { display: block; background: #fff; }
/* 文本层：透明覆盖在 canvas 上，使文字可选 */
.pdf-text-layer {
  position: absolute; left: 0; top: 0; width: 100%; height: 100%;
  overflow: hidden; line-height: 1; opacity: 1; color: transparent;
  mix-blend-mode: multiply;
}
.pdf-text-layer span { position: absolute; white-space: pre; transform-origin: 0 0; cursor: text; }

.pdf-loading { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); color: #ddd; font-size: 16px; }
.pdf-error { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); color: #ff8888; font-size: 15px; max-width: 80vw; text-align: center; white-space: pre-line; }
.pdf-error a { color: #88aaff; }
```

- [ ] **Step 3: 创建 `pdf-viewer.js`**

```javascript
import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');

const container = document.getElementById('pdfContainer');
const loadingEl = document.getElementById('pdfLoading');
const errorEl = document.getElementById('pdfError');
const pageCountEl = document.getElementById('pageCount');
const pageInput = document.getElementById('pageInput');
const zoomLevelEl = document.getElementById('zoomLevel');

let pdfDoc = null;
let scale = 1.2;
let currentPage = 1;
let renderedPages = new Set();
let pageRenderTasks = new Map(); // pageNum -> RenderTask

function getQueryParam(name) {
  const params = new URLSearchParams(window.location.search);
  return params.get(name);
}

function showError(msg) {
  loadingEl.hidden = true;
  errorEl.hidden = false;
  errorEl.textContent = msg;
}

async function loadPdf(fileUrl) {
  if (!fileUrl) {
    showError('未指定 PDF 文件。\n请通过右键菜单「用 PDF 翻译器打开」或访问 .pdf 链接触发。');
    return;
  }
  try {
    const loadingTask = pdfjsLib.getDocument(fileUrl);
    pdfDoc = await loadingTask.promise;
    loadingEl.hidden = true;
    pageCountEl.textContent = pdfDoc.numPages;
    pageInput.max = pdfDoc.numPages;
    renderAllPages();
  } catch (err) {
    console.error('[PDF Viewer] Load failed:', err);
    showError('PDF 加载失败：' + err.message + '\n该 PDF 可能需要登录或无法跨域访问。');
  }
}

async function renderPage(pageNum) {
  if (renderedPages.has(pageNum) || !pdfDoc) return;
  const page = await pdfDoc.getPage(pageNum);
  const viewport = page.getViewport({ scale });

  const wrapper = document.createElement('div');
  wrapper.className = 'pdf-page-wrapper';
  wrapper.dataset.pageNum = pageNum;
  wrapper.style.width = viewport.width + 'px';
  wrapper.style.height = viewport.height + 'px';

  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  wrapper.appendChild(canvas);

  const textLayer = document.createElement('div');
  textLayer.className = 'pdf-text-layer';
  wrapper.appendChild(textLayer);

  container.appendChild(wrapper);
  renderedPages.add(pageNum);

  const ctx = canvas.getContext('2d');
  const renderTask = page.render({ canvasContext: ctx, viewport });
  pageRenderTasks.set(pageNum, renderTask);
  await renderTask.promise;
  pageRenderTasks.delete(pageNum);

  // 渲染文本层
  const textContent = await page.getTextContent();
  pdfjsLib.renderTextLayer({
    textContentSource: textContent,
    container: textLayer,
    viewport,
    textDivs: []
  });
}

async function renderAllPages() {
  renderedPages.clear();
  container.innerHTML = '';
  pageRenderTasks.forEach(t => t.cancel && t.cancel());
  pageRenderTasks.clear();
  for (let i = 1; i <= pdfDoc.numPages; i++) {
    await renderPage(i);
  }
}

function updateZoom(newScale) {
  scale = Math.max(0.4, Math.min(3, newScale));
  zoomLevelEl.textContent = Math.round(scale * 100 / 1.2) + '%';
  renderAllPages();
}

function goToPage(n) {
  if (!pdfDoc) return;
  n = Math.max(1, Math.min(pdfDoc.numPages, n));
  currentPage = n;
  pageInput.value = n;
  const wrapper = container.querySelector('.pdf-page-wrapper[data-page-num="' + n + '"]');
  if (wrapper) wrapper.scrollIntoView({ behavior: 'smooth' });
}

document.getElementById('prevPage').addEventListener('click', () => goToPage(currentPage - 1));
document.getElementById('nextPage').addEventListener('click', () => goToPage(currentPage + 1));
pageInput.addEventListener('change', () => goToPage(parseInt(pageInput.value, 10)));
document.getElementById('zoomIn').addEventListener('click', () => updateZoom(scale * 1.2));
document.getElementById('zoomOut').addEventListener('click', () => updateZoom(scale / 1.2));
document.getElementById('fitWidth').addEventListener('click', async () => {
  if (!pdfDoc) return;
  const page = await pdfDoc.getPage(1);
  const baseViewport = page.getViewport({ scale: 1 });
  const containerWidth = container.clientWidth - 32;
  updateZoom(containerWidth / baseViewport.width);
});

const fileUrl = getQueryParam('file');
loadPdf(fileUrl);

console.log('[PDF Viewer] loaded');
```

- [ ] **Step 4: 验证（需先完成 Task 3.3 改 manifest 才能加载，此处先做语法检查）**

```bash
node --check pdf-viewer.js 2>&1 || echo "ES module syntax may not parse with node --check; verify by loading in Chrome in Task 3.3"
```

注：`node --check` 对 ES module import 可能报错，这是正常的（node 默认 CommonJS）。真正的验证在 Task 3.3 加载扩展后进行。

- [ ] **Step 5: Commit**

```bash
git add pdf-viewer.html pdf-viewer.css pdf-viewer.js
git commit -m "feat(pdf): add pdf-viewer page with pdfjs rendering and text layer"
```

---

## Task 3.3: manifest web_accessible_resources + background 自动拦截与右键菜单

**Files:**
- Modify: `manifest.json:41-44`（web_accessible_resources 加 pdfjs + viewer）
- Modify: `background.js:621-638`（右键菜单区）+ 新增 tabs.onUpdated 监听

**Interfaces:**
- Consumes: `chrome.runtime.getURL('pdf-viewer.html')`；`config.autoInterceptPdf`（Task 3.4 加，此处先读，缺省默认 true）
- Produces: 访问 `.pdf` URL 自动跳转到 viewer；右键「用 PDF 翻译器打开」

- [ ] **Step 1: 改 `manifest.json` web_accessible_resources**

`manifest.json:41-44` 替换为：

```json
  "web_accessible_resources": [{
    "resources": [
      "translator-popup.css",
      "vendor/pdfjs/*",
      "pdf-viewer.html",
      "pdf-viewer.css",
      "pdf-viewer.js",
      "content.js",
      "config.js"
    ],
    "matches": ["<all_urls>"]
  }],
```

- [ ] **Step 2: 改 `background.js` 右键菜单 + 新增 PDF 拦截**

把 `background.js:621-638`（右键菜单整段）替换为：

```javascript
// ==================== 右键菜单 ====================

// 创建右键菜单
chrome.runtime.onInstalled.addListener(function () {
  chrome.contextMenus.create({
    id: 'translate-page',
    title: '🌐 选区翻译',
    contexts: ['page']
  });
  chrome.contextMenus.create({
    id: 'open-pdf-translator',
    title: '📄 用 PDF 翻译器打开',
    contexts: ['page', 'link']
  });
});

chrome.contextMenus.onClicked.addListener(function (info, tab) {
  if (info.menuItemId === 'translate-page' && tab && tab.id) {
    chrome.tabs.sendMessage(tab.id, { action: 'trigger-page-translate' }).catch(function () {});
  }
  if (info.menuItemId === 'open-pdf-translator') {
    // link 上下文优先用链接 URL，否则用当前页 URL
    const targetUrl = info.linkUrl || (tab && tab.url);
    if (targetUrl) {
      openPdfViewer(targetUrl);
    }
  }
});

// ==================== PDF 自动拦截 ====================

function openPdfViewer(pdfUrl) {
  const viewerUrl = chrome.runtime.getURL('pdf-viewer.html') + '?file=' + encodeURIComponent(pdfUrl);
  chrome.tabs.create({ url: viewerUrl });
}

// 判断 URL 是否可能是 PDF（按后缀，不加权限）
function looksLikePdf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    // 排除扩展自身页面
    if (u.protocol === 'chrome-extension:') return false;
    // 剥离查询参数和锚点后判断后缀
    const path = u.pathname.toLowerCase();
    return path.endsWith('.pdf');
  } catch {
    return false;
  }
}

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
  // 只在 URL 变化完成加载时处理
  if (!changeInfo.url && !tab.url) return;
  const url = changeInfo.url || tab.url;
  if (!url) return;
  // 排除已是 viewer 页
  if (url.startsWith(chrome.runtime.getURL(''))) return;
  if (!looksLikePdf(url)) return;

  // 读取是否开启自动拦截
  chrome.storage.sync.get({ autoInterceptPdf: true }, function (config) {
    if (!config.autoInterceptPdf) return;
    const viewerUrl = chrome.runtime.getURL('pdf-viewer.html') + '?file=' + encodeURIComponent(url);
    chrome.tabs.update(tabId, { url: viewerUrl });
  });
});
```

- [ ] **Step 3: 验证**

1. 重新加载扩展。
2. 访问 `https://arxiv.org/pdf/2401.00001.pdf`（或任意公开 `.pdf` URL）。
3. 应自动跳转到扩展 PDF 查看器页，PDF 渲染、工具条显示页数。
4. 在 PDF 文本上拖选一段文字 → 出现选择图标 📖 → 点击 → 翻译弹窗显示译文（复用 `content.js`）。
5. 右键任意页面 → 菜单有「🌐 选区翻译」和「📄 用 PDF 翻译器打开」。
6. 右键一个 PDF 链接 → 「用 PDF 翻译器打开」→ 新标签打开 viewer 加载该 PDF。
7. 工具条翻页、缩放、页宽适配按钮工作正常。
8. DevTools Console 有 `[PDF Viewer] loaded`，无报错。

- [ ] **Step 4: Commit**

```bash
git add manifest.json background.js
git commit -m "feat(pdf): auto-intercept .pdf URLs and add 'open in PDF translator' context menu"
```

---

## Task 3.4: 设置页 PDF 自动拦截开关

**Files:**
- Modify: `config.js:46`（DEFAULT_CONFIG 加 `autoInterceptPdf`）
- Modify: `options.html:144-150`（FAB 区下方加开关）
- Modify: `options.js:20`（DOM 引用）、`loadSettings`、`saveSettings`

**Interfaces:**
- Consumes: `chrome.storage.sync` 的 `autoInterceptPdf`
- Produces: 设置页可关闭 PDF 自动拦截

- [ ] **Step 1: 改 `config.js` DEFAULT_CONFIG**

`config.js:46`（`showPageTranslateFab: false` 后）新增：

```javascript
  showPageTranslateFab: false,
  // PDF 自动拦截（访问 .pdf URL 自动跳转到扩展查看器）
  autoInterceptPdf: true
```

- [ ] **Step 2: 改 `options.html` 加开关**

`options.html:149`（`</label>` 后，`clearFabCacheBtn` 前）新增：

```html
          <div class="form-group">
            <label class="checkbox-label">
              <input type="checkbox" id="autoInterceptPdf">
              <span>自动用 PDF 翻译器打开 .pdf 链接</span>
            </label>
          </div>
```

- [ ] **Step 3: 改 `options.js` DOM 引用**

`options.js:21`（`showPageTranslateFab` 引用后）新增：

```javascript
  autoInterceptPdf: document.getElementById('autoInterceptPdf'),
```

- [ ] **Step 4: 改 `options.js` loadSettings**

`options.js:296`（`dom.showPageTranslateFab.checked = ...` 后）新增：

```javascript
    dom.autoInterceptPdf.checked = config.autoInterceptPdf !== undefined ? config.autoInterceptPdf : DEFAULT_CONFIG.autoInterceptPdf;
```

- [ ] **Step 5: 改 `options.js` saveSettings**

`options.js:321`（`showPageTranslateFab: ...` 后）新增：

```javascript
    autoInterceptPdf: dom.autoInterceptPdf.checked,
```

- [ ] **Step 6: 验证**

1. 重新加载扩展，打开设置页。
2. 「界面设置」区有「自动用 PDF 翻译器打开 .pdf 链接」复选框（默认勾选）。
3. 取消勾选 → 保存 → 访问 `.pdf` URL → 不再自动跳转（用原生查看器）。
4. 重新勾选 → 保存 → 自动跳转恢复。
5. 关闭自动拦截时，右键 PDF 链接「用 PDF 翻译器打开」仍可用。

- [ ] **Step 7: Commit**

```bash
git add config.js options.html options.js
git commit -m "feat(options): add toggle for PDF auto-intercept"
```

---

## Task 3.5: 更新 AGENTS.md 知识库

**Files:**
- Modify: `AGENTS.md`

**Interfaces:** 无（文档同步）

- [ ] **Step 1: 更新 AGENTS.md 的关键章节**

在 `AGENTS.md` 的"File Changes"区追加阶段 1-3 的变更条目；在"Where to Look"表追加：

| Task | File | Notes |
|------|------|-------|
| 选区翻译引擎 | page-translate.js:1 | picker 模式、enterPickerMode、单块翻译 |
| FAB 拖动 | page-translate.js createFAB | 位移<5px 判点击，位置存 fabPos |
| 弹窗拖动+缩放 | content.js handlePopupMouseDown | 8 handle，几何存 popupPos/popupWidth/popupHeight |
| PDF 查看器 | pdf-viewer.js:1 | pdfjs-dist 渲染、文本层、工具条 |
| PDF 自动拦截 | background.js tabs.onUpdated | 按 .pdf 后缀重定向，autoInterceptPdf 开关 |

在"Conventions"区追加：
- **选区翻译**：FAB 单击/快捷键/右键 → 进选取模式（hover 高亮→click 翻译单块）；Esc/空白/选完即退出；每段译文右上 × 取消。
- **拖动 vs 点击**：FAB 和弹窗用位移 < 5px 且时长 < 300ms 判定点击，否则拖动；位置存 `chrome.storage.sync`。
- **8 handle 缩放**：`data-edge` 为 `n/s/e/w/ne/nw/se/sw`，按 edge 调对应维度。

在"Anti-Patterns"区追加：
- **PDF 不支持全文/选区翻译**：PDF 文本层 DOM 与普通页不同，picker 的 `closest()` 不适用；只支持选文翻译弹窗。

更新顶部 commit hash 和日期。

- [ ] **Step 2: Commit**

```bash
git add AGENTS.md
git commit -m "docs: update AGENTS.md for zone-translate, drag/resize, PDF.js features"
```

---

## 最终验证（全部完成后）

- [ ] **全流程回归**

1. **选区翻译**：FAB 始终「译」；单击/快捷键/右键进选取；hover 高亮→click 翻译单块；Esc/空白/选完退出；× 取消单块；设置页清缓存生效。
2. **拖动缩放**：FAB 可拖且记忆；弹窗任意拖动 + 8 handle 缩放 + 几何记忆；复制/固定按钮不误触发。
3. **PDF**：`.pdf` URL 自动跳 viewer（可关）；viewer 选文弹翻译窗；右键链接可手动打开；工具条翻页/缩放正常。
4. **无回归**：原选文翻译（content.js 的选择图标→弹窗）仍正常工作；LOCAL/REMOTE 模式切换正常；设置页所有原功能正常。
5. DevTools Console 全程无报错。

- [ ] **版本升级建议**

`manifest.json` version 从 `1.6.0` → `2.0.0`（破坏性变更：移除一键全文翻译）。提交：
```bash
git add manifest.json
git commit -m "chore: bump version to 2.0.0 (breaking: replace full-page translate with zone-select)"
```

---

## Self-Review 备注（计划作者）

- **Spec 覆盖**：阶段 1（Task 1.1-1.3）、阶段 2（Task 2.1-2.3）、阶段 3（Task 3.1-3.5）+ AGENTS 同步 = spec 全部章节。
- **类型一致**：`fabPos`/`popupPos` 在 config、content.js、page-translate.js、background.js 中均为 `{x,y}` 或 `null`；`popupHeight` 在 config/options/content 中均为 number（0=自适应）；`autoInterceptPdf` 均为 boolean。
- **消息名兼容**：`trigger-page-translate` 消息名保留（避免改 background+page-translate 两处易漏），语义改为进入选取。
- **pdfjs-dist 版本**：固定 `4.7.76`，worker 与主文件必须同版本（已在 Task 3.1 同源复制保证）。
- **已排除**（spec "不做"）：PDF 全文/选区翻译、OCR、blob/data 自动拦截、file:// PDF — 计划未实现，符合 YAGNI。
