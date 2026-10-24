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
  // 图片翻译进行中标志：loading 期间禁止点击空白关闭弹窗
  let isImageTranslating = false;

  // 选择图标
  let selectionIcon = null;
  let selectionIconTimer = null;
  let pendingTranslateText = '';
  let isPinned = false;
  let lastMouseX = 0;
  let lastMouseY = 0;
  const SELECTION_ICON_TIMEOUT = 5000;

  // 用户偏好配置（从 chrome.storage.sync 加载）
  // 包含 apiKey/translationMode 以便实时计算 effectiveMode，避免缓存键过期污染
  let userConfig = {
    fontSize: DEFAULT_CONFIG.fontSize,
    popupWidth: DEFAULT_CONFIG.popupWidth,
    popupHeight: DEFAULT_CONFIG.popupHeight,
    popupPos: DEFAULT_CONFIG.popupPos,
    popupBorderColor: DEFAULT_CONFIG.popupBorderColor,
    popupBorderWidth: DEFAULT_CONFIG.popupBorderWidth,
    translationMode: DEFAULT_CONFIG.translationMode,
    apiKey: DEFAULT_CONFIG.apiKey,
    targetLanguage: DEFAULT_CONFIG.targetLanguage
  };

  // ==================== 翻译缓存（缓存上下文模块） ====================
  // 键 = text|targetLanguage|mode；语言/模式由模块内部订阅 storage 统一维护，
  // 读写同源，消除「读用本地态、写用响应态」的键碎片化

  /**
   * 实时计算当前生效的翻译模式
   * 不能用缓存值——用户可能随时在设置页改 API Key/模式（仅弹窗模式徽章展示用）
   */
  function currentEffectiveMode() {
    return getEffectiveMode(userConfig) || TRANSLATION_MODE.LOCAL;
  }

  var popupCache = CacheContext.create();
  popupCache.bind(chrome.storage.sync);

  // ==================== 弹窗尺寸管理 ====================
  // 弹窗宽度 & 字体大小统一使用 chrome.storage.sync 持久化
  const MIN_POPUP_WIDTH = 200;
  const MAX_POPUP_WIDTH = 800;
  const MIN_FONT_SIZE = 10;
  const MAX_FONT_SIZE = 28;
  const MIN_POPUP_HEIGHT = 120;
  const MAX_POPUP_HEIGHT = 600;
  const DRAG_THRESHOLD = 5; // 位移小于此值视为点击

  /**
   * 从 chrome.storage.sync 加载 UI 偏好配置
   */
  async function loadUIConfig() {
    try {
      const result = await chrome.storage.sync.get({
        fontSize: DEFAULT_CONFIG.fontSize,
        popupWidth: DEFAULT_CONFIG.popupWidth,
        popupHeight: DEFAULT_CONFIG.popupHeight,
        popupBorderColor: DEFAULT_CONFIG.popupBorderColor,
        popupBorderWidth: DEFAULT_CONFIG.popupBorderWidth,
        translationMode: DEFAULT_CONFIG.translationMode,
        apiKey: DEFAULT_CONFIG.apiKey,
        targetLanguage: DEFAULT_CONFIG.targetLanguage
      });
      // 弹窗位置存 storage.local（拖动持久化，无需跨设备同步）
      const local = await chrome.storage.local.get({ popupPos: null });
      userConfig.fontSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, result.fontSize));
      userConfig.popupWidth = Math.max(MIN_POPUP_WIDTH, Math.min(MAX_POPUP_WIDTH, result.popupWidth));
      userConfig.popupHeight = result.popupHeight || 0;
      userConfig.popupBorderColor = result.popupBorderColor || DEFAULT_CONFIG.popupBorderColor;
      userConfig.popupBorderWidth = result.popupBorderWidth || DEFAULT_CONFIG.popupBorderWidth;
      userConfig.popupPos = local.popupPos || null;
      // 同步翻译模式相关字段，使 currentEffectiveMode() 实时反映用户设置
      userConfig.translationMode = result.translationMode || DEFAULT_CONFIG.translationMode;
      userConfig.apiKey = result.apiKey || '';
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
        textEl.style.setProperty('color', '#1A202C', 'important'); // 正文色与边框色解耦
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
      if (changes.popupHeight) {
        userConfig.popupHeight = changes.popupHeight.newValue || 0;
      }
      if (changes.popupBorderColor) {
        userConfig.popupBorderColor = changes.popupBorderColor.newValue;
      }
      if (changes.popupBorderWidth) {
        userConfig.popupBorderWidth = changes.popupBorderWidth.newValue;
      }
      if (changes.translationMode) {
        userConfig.translationMode = changes.translationMode.newValue || DEFAULT_CONFIG.translationMode;
      }
      if (changes.apiKey) {
        userConfig.apiKey = changes.apiKey.newValue || '';
      }
      applyPopupStyles();
    }
    // 弹窗位置在 local 区域（拖动持久化）
    if (area === 'local' && changes.popupPos) {
      userConfig.popupPos = changes.popupPos.newValue || null;
    }
  });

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
    // 点到译文文本区域允许选择文本，不触发拖动
    if (e.target.closest('.translated-text')) return;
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

  // 合帧：mousemove 只记录最新坐标，实际布局写操作每帧最多一次（避免每事件强制布局）
  let dragFrame = null;
  function handlePopupMouseMove(e) {
    if (!popupDragState) return;
    popupDragState.lastX = e.clientX;
    popupDragState.lastY = e.clientY;
    if (dragFrame !== null) return;
    dragFrame = requestAnimationFrame(function () {
      dragFrame = null;
      paintPopupDrag();
    });
  }

  function cancelDragFrame() {
    if (dragFrame !== null) {
      cancelAnimationFrame(dragFrame);
      dragFrame = null;
    }
  }

  function paintPopupDrag() {
    if (!popupDragState) return;
    const popup = document.getElementById('ai-translator-popup');
    if (!popup) return;
    const dx = (popupDragState.lastX !== undefined ? popupDragState.lastX : popupDragState.startX) - popupDragState.startX;
    const dy = (popupDragState.lastY !== undefined ? popupDragState.lastY : popupDragState.startY) - popupDragState.startY;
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

  // 宽高写入 sync 的防抖：多次 mouseup 合并为一次写入，避免拖拽场景触发配额
  let sizePersistTimer = null;
  function scheduleSizePersist(width, height) {
    if (sizePersistTimer !== null) {
      clearTimeout(sizePersistTimer);
    }
    sizePersistTimer = setTimeout(() => {
      sizePersistTimer = null;
      chrome.storage.sync.set({
        popupWidth: Math.max(MIN_POPUP_WIDTH, Math.min(MAX_POPUP_WIDTH, width)),
        popupHeight: height
      });
    }, 1500);
  }

  function handlePopupMouseUp(e) {
    // 鼠标可能在一个帧内完成移动：先把最后一帧画出来，再结束拖动，
    // 否则最后一小段位移会丢失（且 moved 可能永远不置位）
    if (popupDragState) {
      if (e && typeof e.clientX === 'number') {
        popupDragState.lastX = e.clientX;
        popupDragState.lastY = e.clientY;
      }
      cancelDragFrame();
      paintPopupDrag();
    } else {
      cancelDragFrame();
    }
    if (!popupDragState) return;
    const popup = document.getElementById('ai-translator-popup');
    const wasMoved = popupDragState.moved;
    const mode = popupDragState.mode;
    popupDragState = null;

    if (wasMoved && popup) {
      const rect = popup.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      // 位置存 storage.local：无需跨设备同步，且避开 sync 写入配额（拖拽频率最高的键）
      chrome.storage.local.set({
        popupPos: { x: Math.round(rect.left), y: Math.round(rect.top) }
      });
      // 宽高保留 sync（跨设备同步 UI 偏好），防抖合并写入
      scheduleSizePersist(
        Math.max(MIN_POPUP_WIDTH, Math.min(MAX_POPUP_WIDTH, w)),
        mode === 'resize' ? Math.max(MIN_POPUP_HEIGHT, Math.min(MAX_POPUP_HEIGHT, h)) : userConfig.popupHeight
      );
    }
  }

  // 全局监听（document 上，因为鼠标可能移出弹窗）
  document.addEventListener('mousemove', handlePopupMouseMove);
  document.addEventListener('mouseup', handlePopupMouseUp);
  // 取消兜底：鼠标在窗口外松开、窗口失焦、触控/笔取消时，拖动状态必须复位
  // （否则弹窗会一直跟着光标走）
  function cancelPopupDrag() {
    cancelDragFrame();
    if (popupDragState) popupDragState = null;
  }
  window.addEventListener('blur', cancelPopupDrag);
  document.addEventListener('pointercancel', cancelPopupDrag, true);

  // 窗口尺寸变化：把弹窗重新夹回视口内（否则会停在屏幕外且无法拖回）
  let resizeReflowTimer = null;
  window.addEventListener('resize', function () {
    if (resizeReflowTimer !== null) clearTimeout(resizeReflowTimer);
    resizeReflowTimer = setTimeout(function () {
      resizeReflowTimer = null;
      const popup = document.getElementById('ai-translator-popup');
      if (!popup) return;
      const rect = popup.getBoundingClientRect();
      const clamped = applyClampedPos(rect.left, rect.top, rect.width, rect.height);
      popup.style.left = clamped.left + 'px';
      popup.style.top = clamped.top + 'px';
      popup.style.right = 'auto';
      popup.style.bottom = 'auto';
    }, 150);
  });

  // ==================== 选择图标 ====================
  /**
   * 检测 position:fixed 是否被祖先元素的 transform/filter/will-change 等属性破坏
   * （PDF.js viewer 容器常有 transform，导致 fixed 定位错乱）
   * @returns {boolean} true 表示 fixed 定位可靠
   */
  function isFixedPositionReliable() {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;visibility:hidden;pointer-events:none;';
    document.body.appendChild(probe);
    const rect = probe.getBoundingClientRect();
    probe.remove();
    // fixed 可靠时 getBoundingClientRect 应为 (0,0)；被 transform 破坏时偏移非零
    return Math.abs(rect.left) < 1 && Math.abs(rect.top) < 1;
  }

  function createSelectionIcon(text, x, y) {
    removeSelectionIcon();
    pendingTranslateText = text;

    const icon = document.createElement('div');
    icon.className = 'ai-translator-selection-icon';
    icon.textContent = '📖';

    // 检测 fixed 定位是否可靠（PDF.js viewer 的 transform 会破坏 fixed）
    const fixedReliable = isFixedPositionReliable();
    if (fixedReliable) {
      // 普通页面：fixed 定位，x/y 是视口坐标
      icon.style.position = 'fixed';
      icon.style.left = (x + 12) + 'px';
      icon.style.top = (y + 12) + 'px';
    } else {
      // PDF.js viewer 等场景：fixed 失效，改用 absolute + 补偿 scroll 偏移
      // x/y 仍是视口坐标（来自 getBoundingClientRect），需加 scrollX/Y 转为文档坐标
      icon.style.position = 'absolute';
      icon.style.left = (x + 12 + window.scrollX) + 'px';
      icon.style.top = (y + 12 + window.scrollY) + 'px';
    }

    icon.addEventListener('click', function (e) {
      e.stopPropagation();
      triggerTranslationFromIcon();
    });

    // 自动消失
    selectionIconTimer = setTimeout(removeSelectionIcon, SELECTION_ICON_TIMEOUT);

    // 必须挂到 body 直接子节点，避免被任何 transform 容器包裹
    // 挂到 documentElement 避免 PDF.js stacking context 遮挡
    document.documentElement.appendChild(icon);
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
    translateTextDirectly(text);
  }

  /**
   * 直接翻译指定文本并弹出翻译窗口
   * 提取出来便于复用：selection icon 点击、扩展页面选中文本、右键菜单翻译选中内容
   */
  function translateTextDirectly(text) {
    if (!text || text.length < 2) return;

    selectedText = text;
    const cachedResult = popupCache.getCache(text);
    if (cachedResult) {
      createTranslatorPopup(text);
      updateTranslationResult(cachedResult);
      return;
    }

    createTranslatorPopup(text);
    requestTranslation(text)
      .then(({ translation, mode }) => {
        popupCache.setCache(text, translation);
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
      const cached = popupCache.getCache(text);
      if (cached) {
        createTranslatorPopup(text);
        updateTranslationResult(cached);
      } else {
        createTranslatorPopup(text);
        requestTranslation(text)
          .then(({ translation, mode }) => {
            popupCache.setCache(text, translation);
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
    const cachedResult = popupCache.getCache(text);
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
        popupCache.setCache(text, translation);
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

    // 注意：不使用内联 style 属性（违反 chrome-extension:// 页面的 CSP style-src 'self'）
    // 字体大小/颜色等动态样式通过 createTranslatorPopup 后的 setProperty 设置
    popup.innerHTML = `
      ${handlesHtml}
      <div class="translator-header">
        <div class="translator-drag-indicator" title="拖动移动"></div>
        <button class="translator-pin-btn" id="translator-pin-btn" title="固定弹窗">📌</button>
        <button class="translator-copy-btn" id="translator-copy-btn" title="复制翻译结果">📋</button>
      </div>
      <div class="translator-text translated-text">正在翻译...</div>
    `;

    // 通过 setProperty 设置动态样式（CSP 允许 JS 设置的 inline style，禁止 HTML 属性中的 inline style）
    const textEl = popup.querySelector('.translated-text');
    if (textEl) {
      textEl.style.setProperty('font-size', userConfig.fontSize + 'px');
      textEl.style.setProperty('line-height', '1.7');
      // 正文颜色与边框颜色解耦：边框色可自由取色，正文始终使用高对比语义色
      // （暗色主题由 translator-popup.css 的 !important 覆盖）
      textEl.style.setProperty('color', '#1A202C', 'important');
    }

    // 挂到 documentElement（html）而非 body：
    // PDF.js 的 #outerContainer 完全覆盖 body 且有独立 stacking context，
    // 弹窗挂到 body 会被遮挡。挂到 documentElement 可避开所有 body 内 stacking context。
    document.documentElement.appendChild(popup);
    // 强制内联 z-index 确保盖过 PDF.js 所有元素
    popup.style.setProperty('z-index', '2147483647', 'important');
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

    // 拦截弹窗内的滚轮事件：鼠标在弹窗任意位置滚动时，滚动译文内容而非页面
    // .translated-text 有 overflow-y:auto 可独立滚动，但 wheel 事件可能冒泡到
    // 页面导致页面也滚动。这里确保：只要译文内容可滚动，滚轮就只滚动译文
    //
    // 用 requestAnimationFrame 做自定义平滑动画：每帧像素级滚动，
    // 连续滚轮事件会累加 delta 到目标值，动画不会被打断，丝滑不卡顿
    let scrollTarget = null;  // 目标 scrollTop
    let scrollRafId = null;   // 当前 raf id
    // 原生滚动：此前的 0.12 缓动每格滚轮要约 600ms 才停稳，触控板惯性完全丢失。
    // 仅在"内容确实可滚动"时接管，其余情况让事件冒泡给页面。
    const SCROLL_EASE = 0.85;

    popup.addEventListener('wheel', function (e) {
      const textEl = popup.querySelector('.translated-text');
      if (!textEl) return;

      // 译文内容不可滚动（未超出容器）→ 不干预，让页面正常滚动
      if (textEl.scrollHeight <= textEl.clientHeight) return;

      // 阻止页面滚动
      e.preventDefault();
      e.stopPropagation();

      const maxScroll = textEl.scrollHeight - textEl.clientHeight;
      // 初始化目标值为当前 scrollTop（首次滚动或动画结束后的新起点）
      if (scrollTarget === null) scrollTarget = textEl.scrollTop;
      // 累加 delta，clamp 到合法范围
      scrollTarget = Math.max(0, Math.min(maxScroll, scrollTarget + e.deltaY));

      // 已有动画在跑就不重复启动
      if (scrollRafId !== null) return;

      // raf 动画：每帧向目标靠近 SCROLL_EASE 比例，实现缓动
      function step() {
        const current = textEl.scrollTop;
        const diff = scrollTarget - current;
        // 差距小于 1px 直接到位，结束动画
        if (Math.abs(diff) < 1) {
          textEl.scrollTop = scrollTarget;
          scrollTarget = null;
          scrollRafId = null;
          return;
        }
        // 缓动：每帧移动差距的 SCROLL_EASE
        textEl.scrollTop = current + diff * SCROLL_EASE;
        scrollRafId = requestAnimationFrame(step);
      }
      scrollRafId = requestAnimationFrame(step);
    }, { passive: false });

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

  function handleOutsideClick(event) {
    const popup = document.getElementById('ai-translator-popup');
    if (popup && !popup.contains(event.target)) {
      // 固定状态 → 不关闭弹窗
      if (isPinned) {
        return;
      }

      // 图片翻译进行中 → 不关闭弹窗（用户必须等翻译完成或失败）
      if (isImageTranslating) {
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

    // response 可能为 undefined：MV3 service worker 休眠后唤醒失败、
    // 消息通道关闭、或 background 监听器未返回 true 时均会发生
    if (!response || response.success === false) {
      throw new Error(response ? response.error : '翻译请求无响应，请重试');
    }

    // 更新本地 userConfig 的 mode/apiKey，使后续缓存键实时反映真实生效模式
    if (response.mode) {
      if (response.mode === TRANSLATION_MODE.LOCAL) {
        userConfig.translationMode = TRANSLATION_MODE.LOCAL;
      } else {
        userConfig.translationMode = TRANSLATION_MODE.REMOTE;
      }
    }

    return {
      translation: response.translation,
      mode: response.mode || currentEffectiveMode()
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

      // 弹窗已存在时（无论是否固定），选中新文本 → 原地更新弹窗内容，不闪动
      // 这样用户在弹窗未关闭时选中新文本会自动触发新翻译，无需点图标
      if (existingPopup) {
        reusePopupForNewTranslation(text);
        return;
      }

      // 使用鼠标松开时的位置（event.clientX/Y），而非选区右下角，
      // 确保图标始终出现在鼠标旁边
      const iconX = event.clientX;
      const iconY = event.clientY;
      lastMouseX = event.clientX;
      lastMouseY = event.clientY;

      // 移除旧图标
      removeSelectionIcon();

      // 显示选择图标（所有页面统一行为：选中→图标→点击图标才弹翻译窗口）
      createSelectionIcon(text, iconX, iconY);
    }, 200);
  }

  function handleKeyDown(event) {
    if (event.key === 'Escape') {
      closeExistingPopup();
      removeSelectionIcon();
      return;
    }
  }

  // 处理 trigger-translation：抽成函数，便于在 _targetTabId 核对后再执行
  function handleTriggerTranslation(sendResponse) {
    const text = getSelectedText();
    if (text && text.length >= 2) {
      selectedText = text;

      const cachedResult = popupCache.getCache(text);
      if (cachedResult) {
        console.log('[AI Translator] Cache hit (shortcut)');
        createTranslatorPopup(text);
        updateTranslationResult(cachedResult);
        sendResponse({ success: true, cached: true });
        return;
      }

      createTranslatorPopup(text);
      requestTranslation(text)
        .then(({ translation, mode }) => {
          popupCache.setCache(text, translation);
          updateTranslationResult(translation);
          sendResponse({ success: true, translation, mode });
        })
        .catch(error => {
          showTranslationError(error);
          sendResponse({ success: false, error: error.message });
        });
      // 异步响应，channel 由调用方保持
    } else {
      sendResponse({ success: false, error: 'No text selected' });
    }
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'trigger-translation') {
      // 统一消息协议：扩展页广播核对（_targetTabId）/ 普通页直投由共享模块处理
      return MessageUtils.handleTabMessage(request, sender, sendResponse, function (sendResponse) {
        handleTriggerTranslation(sendResponse);
      });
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

  // ==================== 图片翻译弹窗接口 ====================
  // 监听 image-translate.js 发来的自定义事件，复用现有翻译弹窗显示图片翻译结果
  // 这样弹窗的拖动/缩放/复制/固定功能全部复用，无需重复实现
  window.addEventListener('ai-translator:show-image-popup', function (e) {
    console.log('[AI Translator] show-image-popup received, detail=', e.detail);
    const { sourceText, translation, mode, error } = e.detail || {};
    const label = sourceText || '🖼️ 图片选区翻译';
    selectedText = label;
    // 先关闭已有弹窗（避免复用旧弹窗时 loading 文本残留）
    const existing = document.getElementById('ai-translator-popup');
    if (existing) existing.remove();
    createTranslatorPopup(label);
    const popup = document.getElementById('ai-translator-popup');
    console.log('[AI Translator] popup created, exists:', !!popup);
    if (error) {
      showTranslationError(new Error(error));
    } else if (translation) {
      updateTranslationResult(translation);
      if (mode) {
        popupCache.setCache(label, translation);
      }
    }
  });

  // 图片翻译加载中：先弹窗显示「正在识别图片并翻译...」
  window.addEventListener('ai-translator:loading-image-popup', function (e) {
    console.log('[AI Translator] loading-image-popup received');
    const { sourceText } = e.detail || {};
    const label = sourceText || '🖼️ 图片选区翻译';
    selectedText = label;
    // 先关闭已有弹窗
    const existing = document.getElementById('ai-translator-popup');
    if (existing) existing.remove();
    createTranslatorPopup(label);
    const popup = document.getElementById('ai-translator-popup');
    if (popup) {
      // 强制可见：PDF.js 等复杂页面可能遮挡弹窗
      popup.style.setProperty('z-index', '2147483647', 'important');
      popup.style.setProperty('display', 'block', 'important');
      const textEl = popup.querySelector('.translated-text');
      if (textEl) {
        textEl.innerHTML = '🖼️ 正在识别图片并翻译...';
      }
      console.log('[AI Translator] loading popup shown, rect:', popup.getBoundingClientRect());
    }
  });

  // 绑定事件监听器
  // 使用 capture 阶段：PDF.js viewer 等复杂应用会在 bubble 阶段 stopPropagation，
  // 改用 capture 可确保 content script 总能收到事件
  document.addEventListener('mouseup', handleMouseUp, true);
  document.addEventListener('keydown', handleKeyDown);
  document.addEventListener('mousedown', handleDocumentMouseDown, true);

  // 初始化时加载 UI 偏好配置
  loadUIConfig();

  // ==================== 暴露图片翻译弹窗接口到 window ====================
  // image-translate.js 通过直接调用（而非 CustomEvent）触发弹窗，
  // 避免 CustomEvent 在某些场景下可能丢失的问题

  /**
   * 确保 popup 存在，不存在则创建
   * 复用已有弹窗避免 remove+create 导致的视觉闪烁
   * @returns {HTMLElement} popup 元素
   */
  function ensureImagePopupExists() {
    let popup = document.getElementById('ai-translator-popup');
    if (!popup) {
      // 弹窗不存在（异常情况），创建新的
      const label = '🖼️ 图片选区翻译';
      selectedText = label;
      createTranslatorPopup(label);
      popup = document.getElementById('ai-translator-popup');
    }
    if (popup) {
      popup.style.setProperty('z-index', '2147483647', 'important');
      popup.style.setProperty('display', 'block', 'important');
    }
    return popup;
  }

  window.__aiTranslatorShowImagePopup = function (translation, mode) {
    console.log('[AI Translator] __aiTranslatorShowImagePopup called, translation length:', translation ? translation.length : 0);
    // 翻译完成，清除 loading 标志，允许关闭弹窗
    isImageTranslating = false;
    const label = '🖼️ 图片选区翻译';
    selectedText = label;
    // 复用已有弹窗，避免 remove+create 闪烁
    const popup = ensureImagePopupExists();
    if (translation) {
      updateTranslationResult(translation);
      if (mode) {
        popupCache.setCache(label, translation);
      }
    }
  };

  window.__aiTranslatorShowImageError = function (errorMsg) {
    console.log('[AI Translator] __aiTranslatorShowImageError called:', errorMsg);
    // 翻译失败，清除 loading 标志，允许关闭弹窗
    isImageTranslating = false;
    const label = '🖼️ 图片选区翻译';
    selectedText = label;
    // 复用已有弹窗，避免 remove+create 闪烁
    ensureImagePopupExists();
    showTranslationError(new Error(errorMsg));
  };

  window.__aiTranslatorShowImageLoading = function () {
    console.log('[AI Translator] __aiTranslatorShowImageLoading called');
    // 设置 loading 标志：翻译进行中，禁止点击空白关闭弹窗
    isImageTranslating = true;
    const label = '🖼️ 图片选区翻译';
    selectedText = label;
    // loading 阶段：如果已有弹窗先移除（可能是上一次翻译的残留），
    // 然后创建新弹窗显示 loading 文本
    const existing = document.getElementById('ai-translator-popup');
    if (existing) existing.remove();
    createTranslatorPopup(label);
    const popup = document.getElementById('ai-translator-popup');
    if (popup) {
      popup.style.setProperty('z-index', '2147483647', 'important');
      popup.style.setProperty('display', 'block', 'important');
      const textEl = popup.querySelector('.translated-text');
      if (textEl) {
        textEl.innerHTML = '🖼️ 正在识别图片并翻译...';
      }
      console.log('[AI Translator] Loading popup shown immediately, isImageTranslating:', isImageTranslating);
    }
  };

  console.log('[AI Translator] Event listeners attached (capture phase), image popup APIs exposed');
}
