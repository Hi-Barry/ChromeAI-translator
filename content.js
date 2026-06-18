/**
 * Content Script - 监听文本选择并显示翻译浮动卡片
 */

// 防止重复初始化
if (window.translatorContentScriptLoaded) {
  console.log('[AI Translator] Content script already loaded');
} else {
  window.translatorContentScriptLoaded = true;
  console.log('[AI Translator] Content script loaded');

  // 当前选中的文本
  let selectedText = '';
  let currentPopup = null;
  // 防抖定时器
  let mouseUpTimer = null;
  // 加载超时定时器
  let loadingTimer = null;

  // 选择图标
  let selectionIcon = null;
  let selectionIconTimer = null;
  let pendingTranslateText = '';
  let isPinned = false;
  let lastMouseX = 0;
  let lastMouseY = 0;
  const SELECTION_ICON_TIMEOUT = 5000;

  // 用户偏好配置（从 chrome.storage.sync 加载）
  let userConfig = {
    fontSize: DEFAULT_CONFIG.fontSize,
    popupWidth: DEFAULT_CONFIG.popupWidth,
    popupBorderColor: DEFAULT_CONFIG.popupBorderColor,
    popupBorderWidth: DEFAULT_CONFIG.popupBorderWidth
  };

  // ==================== LRU 缓存实现 ====================
  const MAX_CACHE_SIZE = 100;
  const translationCache = new Map();

  // 缓存的 effective mode（从最近一次翻译请求更新）
  let cachedEffectiveMode = TRANSLATION_MODE.REMOTE;

  /**
   * 生成包含翻译模式的缓存键，避免本地/远程翻译结果互相污染
   */
  function getCacheKey(text, mode) {
    // 如果没有传入 mode，使用最后一次已知的 mode
    const m = mode || cachedEffectiveMode || TRANSLATION_MODE.REMOTE;
    return `${text}|${m}`;
  }

  function setCache(key, value) {
    // key 可以是 string（完整缓存键）或 { text, mode } 对象
    const cacheKey = typeof key === 'string' ? key : getCacheKey(key.text, key.mode);
    if (translationCache.has(cacheKey)) {
      translationCache.delete(cacheKey);
    }
    if (translationCache.size >= MAX_CACHE_SIZE) {
      const firstKey = translationCache.keys().next().value;
      translationCache.delete(firstKey);
    }
    translationCache.set(cacheKey, value);
  }

  function getCache(key) {
    // key 可以是 string（完整缓存键）或 { text, mode } 对象
    const cacheKey = typeof key === 'string' ? key : getCacheKey(key.text, key.mode);
    return translationCache.get(cacheKey);
  }

  // ==================== 弹窗尺寸管理 ====================
  // 弹窗宽度 & 字体大小统一使用 chrome.storage.sync 持久化
  const MIN_POPUP_WIDTH = 200;
  const MAX_POPUP_WIDTH = 800;
  const MIN_FONT_SIZE = 10;
  const MAX_FONT_SIZE = 28;

  /**
   * 从 chrome.storage.sync 加载 UI 偏好配置
   */
  async function loadUIConfig() {
    try {
      const result = await chrome.storage.sync.get({
        fontSize: DEFAULT_CONFIG.fontSize,
        popupWidth: DEFAULT_CONFIG.popupWidth,
        popupBorderColor: DEFAULT_CONFIG.popupBorderColor,
        popupBorderWidth: DEFAULT_CONFIG.popupBorderWidth
      });
      userConfig.fontSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, result.fontSize));
      userConfig.popupWidth = Math.max(MIN_POPUP_WIDTH, Math.min(MAX_POPUP_WIDTH, result.popupWidth));
      userConfig.popupBorderColor = result.popupBorderColor || DEFAULT_CONFIG.popupBorderColor;
      userConfig.popupBorderWidth = result.popupBorderWidth || DEFAULT_CONFIG.popupBorderWidth;

      // 如果弹窗已存在，实时更新样式
      applyPopupStyles();
    } catch (e) {
      console.error('[AI Translator] Failed to load UI config:', e);
    }
  }

/**
   * 实时更新已有弹窗的样式
   */
  function applyPopupStyles() {
    const popup = document.getElementById('ai-translator-popup');
    if (popup) {
      popup.style.width = userConfig.popupWidth + 'px';
      popup.style.borderColor = userConfig.popupBorderColor;
      popup.style.borderWidth = userConfig.popupBorderWidth + 'px';
      const textEl = popup.querySelector('.translated-text');
      if (textEl) {
        textEl.style.fontSize = userConfig.fontSize + 'px';
        textEl.style.lineHeight = '1.7';
        textEl.style.color = userConfig.popupBorderColor; // 文字颜色与边框颜色一致
      }
    }
  }

  // 监听 storage 变化（用户在设置页修改后实时生效）
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') {
      if (changes.fontSize) {
        userConfig.fontSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, changes.fontSize.newValue));
      }
      if (changes.popupWidth) {
        userConfig.popupWidth = Math.max(MIN_POPUP_WIDTH, Math.min(MAX_POPUP_WIDTH, changes.popupWidth.newValue));
      }
      if (changes.popupBorderColor) {
        userConfig.popupBorderColor = changes.popupBorderColor.newValue;
      }
      if (changes.popupBorderWidth) {
        userConfig.popupBorderWidth = changes.popupBorderWidth.newValue;
      }
      applyPopupStyles();
    }
  });

  // ==================== 拖拽调整宽度 ====================
  let isDragging = false;
  let dragStartX = 0;
  let dragStartWidth = 0;
  let dragCurrentWidth = 0;

  function handleResizeMouseDown(e) {
    if (e.button !== 0) return;
    const popup = document.getElementById('ai-translator-popup');
    if (!popup) return;
    isDragging = true;
    dragStartX = e.clientX;
    dragStartWidth = popup.offsetWidth;
    dragCurrentWidth = dragStartWidth;
    e.preventDefault();
    e.stopPropagation();
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', handleResizeMouseMove);
    document.addEventListener('mouseup', handleResizeMouseUp);
  }

  function handleResizeMouseMove(e) {
    if (!isDragging) return;
    const popup = document.getElementById('ai-translator-popup');
    if (!popup) return;
    const deltaX = e.clientX - dragStartX;
    let newWidth = dragStartWidth - deltaX;
    newWidth = Math.max(MIN_POPUP_WIDTH, Math.min(MAX_POPUP_WIDTH, newWidth));
    popup.style.width = newWidth + 'px';
    dragCurrentWidth = newWidth;
  }

  function handleResizeMouseUp() {
    if (!isDragging) return;
    isDragging = false;
    document.body.style.userSelect = '';
    document.removeEventListener('mousemove', handleResizeMouseMove);
    document.removeEventListener('mouseup', handleResizeMouseUp);
    // 持久化到 chrome.storage.sync
    userConfig.popupWidth = dragCurrentWidth;
    chrome.storage.sync.set({ popupWidth: dragCurrentWidth });
  }

  // ==================== 选择图标 ====================
  function createSelectionIcon(text, x, y) {
    removeSelectionIcon();
    pendingTranslateText = text;

    const icon = document.createElement('div');
    icon.className = 'ai-translator-selection-icon';
    icon.textContent = '📖';
    icon.style.left = (x + 12) + 'px';
    icon.style.top = (y + 12) + 'px';

    icon.addEventListener('click', function (e) {
      e.stopPropagation();
      triggerTranslationFromIcon();
    });

    // 自动消失
    selectionIconTimer = setTimeout(removeSelectionIcon, SELECTION_ICON_TIMEOUT);

    document.body.appendChild(icon);
    selectionIcon = icon;
  }

  function removeSelectionIcon() {
    if (selectionIconTimer !== null) {
      clearTimeout(selectionIconTimer);
      selectionIconTimer = null;
    }
    if (selectionIcon) {
      selectionIcon.remove();
      selectionIcon = null;
    }
    pendingTranslateText = '';
  }

  function triggerTranslationFromIcon() {
    const text = pendingTranslateText;
    removeSelectionIcon();
    if (!text || text.length < 2) return;

    selectedText = text;
    const cachedResult = getCache(text);
    if (cachedResult) {
      createTranslatorPopup(text);
      updateTranslationResult(cachedResult);
      return;
    }

    createTranslatorPopup(text);
    requestTranslation(text)
      .then(({ translation, mode }) => {
        setCache({ text, mode }, translation);
        updateTranslationResult(translation);
      })
      .catch(error => {
        showTranslationError(error);
      });
  }

  // ==================== 弹窗固定 + 原地更新 ====================
  function reusePopupForNewTranslation(text) {
    selectedText = text;

    // 清除旧定时器
    if (loadingTimer !== null) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }

    const popup = document.getElementById('ai-translator-popup');
    if (!popup) {
      // 弹窗不存在（异常情况），降级为正常创建
      const cached = getCache(text);
      if (cached) {
        createTranslatorPopup(text);
        updateTranslationResult(cached);
      } else {
        createTranslatorPopup(text);
        requestTranslation(text)
          .then(({ translation, mode }) => {
            setCache({ text, mode }, translation);
            updateTranslationResult(translation);
          })
          .catch(error => {
            showTranslationError(error);
          });
      }
      return;
    }

    const textEl = popup.querySelector('.translated-text');
    if (textEl) {
      textEl.textContent = '正在翻译...';
    }

    // 重启加载超时提示
    loadingTimer = setTimeout(() => {
      const el = popup.querySelector('.translated-text');
      if (el && el.textContent === '正在翻译...') {
        el.innerHTML = '⏳ 翻译耗时较长，请耐心等待...';
      }
    }, 8000);

    // 检查缓存
    const cachedResult = getCache(text);
    if (cachedResult) {
      if (loadingTimer !== null) {
        clearTimeout(loadingTimer);
        loadingTimer = null;
      }
      updateTranslationResult(cachedResult);
      return;
    }

    // 发起新翻译
    requestTranslation(text)
      .then(({ translation, mode }) => {
        setCache({ text, mode }, translation);
        updateTranslationResult(translation);
      })
      .catch(error => {
        showTranslationError(error);
      });
  }

  // ==================== 文本选择处理 ====================
  function getSelectedText() {
    const selection = window.getSelection();
    return selection.toString().trim();
  }

  function hasExistingPopup() {
    return document.getElementById('ai-translator-popup') !== null;
  }

  function closeExistingPopup() {
    const existing = document.getElementById('ai-translator-popup');
    if (existing) {
      existing.remove();
      currentPopup = null;
    }
    if (mouseUpTimer !== null) {
      clearTimeout(mouseUpTimer);
      mouseUpTimer = null;
    }
    if (loadingTimer !== null) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }
    selectedText = '';
    isPinned = false;
    document.removeEventListener('click', handleOutsideClick);
    removeSelectionIcon();
  }

  // ==================== 弹窗创建与管理 ====================
  function createTranslatorPopup(originalText) {
    closeExistingPopup();

    const popup = document.createElement('div');
    popup.id = 'ai-translator-popup';
    popup.className = 'ai-translator-popup';
    popup.style.width = userConfig.popupWidth + 'px';

    popup.style.borderColor = userConfig.popupBorderColor;
    popup.style.borderWidth = userConfig.popupBorderWidth + 'px';

    popup.innerHTML = `
      <div class="translator-resize-handle" id="translator-resize-handle"></div>
      <button class="translator-pin-btn" id="translator-pin-btn" title="固定弹窗">📌</button>
      <button class="translator-copy-btn" id="translator-copy-btn" title="复制翻译结果">📋</button>
      <div class="translator-text translated-text" style="font-size: ${userConfig.fontSize}px; line-height: 1.7; color: ${userConfig.popupBorderColor};">正在翻译...</div>
    `;

    document.body.appendChild(popup);
    currentPopup = popup;

    // 8 秒加载超时提示（防止 "正在翻译..." 永久挂起）
    loadingTimer = setTimeout(() => {
      const textEl = popup.querySelector('.translated-text');
      if (textEl && textEl.textContent === '正在翻译...') {
        textEl.innerHTML = '⏳ 翻译耗时较长，请耐心等待...';
      }
    }, 8000);

    const resizeHandle = popup.querySelector('#translator-resize-handle');
    if (resizeHandle) {
      resizeHandle.addEventListener('mousedown', handleResizeMouseDown);
    }

    // 固定按钮事件
    const pinBtn = popup.querySelector('#translator-pin-btn');
    if (pinBtn) {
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

    // 复制按钮事件
    const copyBtn = popup.querySelector('#translator-copy-btn');
    if (copyBtn) {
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
            // Fallback: 使用现代 Clipboard API 的 write 方法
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
              // 最终 fallback：选中文本复制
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

    // 点击弹窗外部关闭
    document.addEventListener('click', handleOutsideClick);

    return popup;
  }

  function handleOutsideClick(event) {
    const popup = document.getElementById('ai-translator-popup');
    if (popup && !popup.contains(event.target)) {
      // 固定状态 → 不关闭弹窗
      if (isPinned) {
        return;
      }

      const selection = window.getSelection();
      const clickedText = selection.toString().trim();

      // 用户选了新文本（不同于当前翻译的文本），不关闭弹窗——
      // handleMouseUp 的防抖定时器会创建新弹窗并触发翻译
      if (clickedText && clickedText.length >= 2 && clickedText !== selectedText) {
        return;
      }

      closeExistingPopup();
      document.removeEventListener('click', handleOutsideClick);
    }
  }

  // ==================== 文本格式化 ====================
  function safeFormatText(text) {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\n/g, '<br>')
      .replace(/  +/g, match => '&nbsp;'.repeat(match.length));
  }

  // ==================== 翻译请求 ====================
  async function requestTranslation(text) {
    const response = await chrome.runtime.sendMessage({
      action: 'translate',
      text: text
    });

    if (response.success === false) {
      throw new Error(response.error);
    }

    // 更新缓存的 effective mode（从 background 响应中获取，避免污染）
    if (response.mode) {
      cachedEffectiveMode = response.mode;
    }

    return {
      translation: response.translation,
      mode: response.mode || cachedEffectiveMode
    };
  }

  function updateTranslationResult(translation) {
    // 清除加载超时定时器
    if (loadingTimer !== null) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }
    const popup = document.getElementById('ai-translator-popup');
    if (!popup) return;

    const translatedTextEl = popup.querySelector('.translated-text');
    if (translatedTextEl) {
      translatedTextEl.innerHTML = safeFormatText(translation);
    }
  }

  function showTranslationError(error) {
    // 清除加载超时定时器
    if (loadingTimer !== null) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }
    const popup = document.getElementById('ai-translator-popup');
    if (!popup) return;

    const translatedTextEl = popup.querySelector('.translated-text');
    if (translatedTextEl) {
      translatedTextEl.innerHTML = `<span class="translator-error">❌ ${safeFormatText(error.message)}</span>`;
    }
  }

  // ==================== 事件处理 ====================
  function handleMouseUp(event) {
    const existingPopup = document.getElementById('ai-translator-popup');
    if (existingPopup && existingPopup.contains(event.target)) {
      return;
    }

    // 点击选择图标本身不处理（图标自己的监听处理）
    if (selectionIcon && selectionIcon.contains(event.target)) {
      return;
    }

    if (mouseUpTimer !== null) {
      clearTimeout(mouseUpTimer);
    }

    mouseUpTimer = setTimeout(() => {
      mouseUpTimer = null;
      const text = getSelectedText();

      if (!text || text.length < 2) {
        return;
      }

      if (text === selectedText) {
        return;
      }

      console.log('[AI Translator] Selected text:', text.substring(0, 50) + (text.length > 50 ? '...' : ''));

      // 记录已处理的文本，防止同一文本重复触发
      selectedText = text;

      // 固定状态下选中新文本 → 原地更新弹窗内容，不闪动
      if (isPinned && existingPopup) {
        reusePopupForNewTranslation(text);
        return;
      }

      // 记录鼠标位置用于定位选择图标
      lastMouseX = event.clientX;
      lastMouseY = event.clientY;

      // 移除旧图标
      removeSelectionIcon();

      // 显示选择图标
      createSelectionIcon(text, lastMouseX, lastMouseY);
    }, 200);
  }

  function handleKeyDown(event) {
    if (event.key === 'Escape') {
      closeExistingPopup();
      removeSelectionIcon();
      return;
    }
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'trigger-translation') {
      const text = getSelectedText();
      if (text && text.length >= 2) {
        selectedText = text;

        const cachedResult = getCache(text);
        if (cachedResult) {
          console.log('[AI Translator] Cache hit (shortcut)');
          createTranslatorPopup(text);
          updateTranslationResult(cachedResult);
          sendResponse({ success: true, cached: true });
          return true;
        }

        createTranslatorPopup(text);
        requestTranslation(text)
          .then(({ translation, mode }) => {
            setCache({ text, mode }, translation);
            updateTranslationResult(translation);
            sendResponse({ success: true, translation, mode });
          })
          .catch(error => {
            showTranslationError(error);
            sendResponse({ success: false, error: error.message });
          });
        return true; // keep channel open for async response
      } else {
        sendResponse({ success: false, error: 'No text selected' });
      }
      return true;
    }
    return false;
  });

  // 全局点击检测：点击非图标区域时移除选择图标
  function handleDocumentMouseDown(event) {
    // 双击/三连击的第二击 mousedown 不移除图标——
    // 此时单词刚被选中，移除图标会导致显示→消失→再显示的闪烁
    if (event.detail >= 2) return;

    if (selectionIcon && !selectionIcon.contains(event.target)) {
      removeSelectionIcon();
    }
  }

  // 绑定事件监听器
  document.addEventListener('mouseup', handleMouseUp);
  document.addEventListener('keydown', handleKeyDown);
  document.addEventListener('mousedown', handleDocumentMouseDown);

  // 初始化时加载 UI 偏好配置
  loadUIConfig();

  console.log('[AI Translator] Event listeners attached');
}
