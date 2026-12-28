/**
 * Content Script - 监听文本选择并显示翻译浮动卡片
 */

// 防止重复初始化
if (window.translatorContentScriptLoaded) {
  debugLog('[AI Translator] Content script already loaded');
} else {
  window.translatorContentScriptLoaded = true;
  debugLog('[AI Translator] Content script loaded');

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
  const SELECTION_ICON_TIMEOUT = 5000;

  // 用户偏好配置（从 chrome.storage.sync 加载）
  // 包含 apiKey/translationMode 以便实时计算 effectiveMode，避免缓存键过期污染
  let userConfig = {
    uiTheme: DEFAULT_CONFIG.uiTheme,
    fontSize: DEFAULT_CONFIG.fontSize,
    popupWidth: DEFAULT_CONFIG.popupWidth,
    popupHeight: DEFAULT_CONFIG.popupHeight,
    popupPos: DEFAULT_CONFIG.popupPos,
    popupBorderColor: DEFAULT_CONFIG.popupBorderColor,
    popupBorderWidth: DEFAULT_CONFIG.popupBorderWidth,
    translationMode: DEFAULT_CONFIG.translationMode,
    apiKey: DEFAULT_CONFIG.apiKey,
    targetLanguage: DEFAULT_CONFIG.targetLanguage,
    // 流式输出开关（默认开）：关闭后退回一次性请求 + 一次性渲染的旧路径
    streamOutput: DEFAULT_CONFIG.streamOutput,
    // 预翻译开关（默认开）：图标出现即预取（仅远程模式生效，见 PrefetchPolicy 门控）
    prefetchTranslation: DEFAULT_CONFIG.prefetchTranslation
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

  var popupReturnFocusEl = null;

  // 加载态看门狗：任何翻译都必须在有限时间内给出结果或明确错误。
  // 预算必须大于最长请求预算（远程思考模型流式 120s + 重试余量），否则健康的长请求会被误判超时；
  // 状态用显式标志判断，不依赖译文区文案（图片路径的加载文案与文本路径不同）。
  var LOADING_WATCHDOG_MS = 130000;
  var loadingWatchdogTimer = null;
  var translationInFlight = false;

  function clearLoadingWatchdog() {
    translationInFlight = false;
    if (loadingWatchdogTimer !== null) {
      clearTimeout(loadingWatchdogTimer);
      loadingWatchdogTimer = null;
    }
  }

  function startLoadingWatchdog() {
    clearLoadingWatchdog();
    translationInFlight = true;
    loadingWatchdogTimer = setTimeout(function () {
      loadingWatchdogTimer = null;
      if (!translationInFlight) return;
      translationInFlight = false;
      // 看门狗终止的可能是图片翻译：同步复位进行中标志，否则弹窗永远点空白关不掉
      isImageTranslating = false;
      showTranslationError(new Error('翻译超时，请重试'));
    }, LOADING_WATCHDOG_MS);
  }

  // ==================== 进行中状态（显式状态机，不靠占位文案比较） ====================
  // 曾经：8 秒「耗时较长」提示靠 `textContent === '正在翻译...'` 判断，
  // 任何增量写入都会让它永久失效（用户盯着跳动的点等到超时）。改为显式阶段：
  //   idle → loading → (thinking) → streaming → done | error
  // 提示与阶段解耦：只要还在进行中，8 秒后就在状态行给出「耗时较长」提示。
  var POPUP_PHASE = {
    IDLE: 'idle',
    LOADING: 'loading',
    THINKING: 'thinking',
    STREAMING: 'streaming',
    DONE: 'done',
    ERROR: 'error'
  };
  var popupPhase = POPUP_PHASE.IDLE;
  var STREAM_CURSOR_HTML = '<span class="translator-cursor" aria-hidden="true"></span>';
  var LONG_WAIT_HINT = '⏳ 翻译耗时较长，请耐心等待...';

  function popupTextEl() {
    const popup = document.getElementById('ai-translator-popup');
    return popup ? popup.querySelector('.translated-text') : null;
  }

  function popupStatusEl() {
    const popup = document.getElementById('ai-translator-popup');
    return popup ? popup.querySelector('.translator-status') : null;
  }

  function popupErrorBarEl() {
    const popup = document.getElementById('ai-translator-popup');
    return popup ? popup.querySelector('.translator-errorbar') : null;
  }

  /** 流式期间结果区标记忙碌并暂停逐次播报；完成时恢复播报（整段只写一次 → 只念一遍） */
  function setResultBusy(busy) {
    const el = popupTextEl();
    if (!el) return;
    el.setAttribute('aria-busy', busy ? 'true' : 'false');
    el.setAttribute('aria-live', busy ? 'off' : 'polite');
  }

  function hideLongWaitHint() {
    const status = popupStatusEl();
    if (!status) return;
    status.hidden = true;
    status.textContent = '';
  }

  /** 8 秒提示：进行中的任何阶段都有效（含已有增量到达之后），完成/失败即撤下 */
  function startLongWaitTimer() {
    if (loadingTimer !== null) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }
    hideLongWaitHint();
    loadingTimer = setTimeout(function () {
      loadingTimer = null;
      if (popupPhase !== POPUP_PHASE.LOADING &&
          popupPhase !== POPUP_PHASE.THINKING &&
          popupPhase !== POPUP_PHASE.STREAMING) return;
      const status = popupStatusEl();
      if (!status) return;
      status.textContent = LONG_WAIT_HINT;
      status.hidden = false;
    }, 8000);
  }

  /** 一次翻译的开始：显式进入 loading，重置提示/错误态并标记忙碌 */
  function beginPopupActivity() {
    popupPhase = POPUP_PHASE.LOADING;
    const popup = document.getElementById('ai-translator-popup');
    if (popup) popup.classList.remove('has-error');
    const el = popupTextEl();
    if (el) el.classList.remove('is-partial');
    hideErrorBar();
    setResultBusy(true);
  }

  /** 推理阶段：只显示计时（推理原文永不渲染） */
  function showThinking(seconds) {
    if (popupPhase === POPUP_PHASE.DONE || popupPhase === POPUP_PHASE.ERROR) return;
    const el = popupTextEl();
    if (!el) return;
    popupPhase = POPUP_PHASE.THINKING;
    const n = Math.max(1, Math.floor(Number(seconds) || 0));
    el.classList.remove('is-partial');
    el.innerHTML = '<span class="translator-loading translator-thinking">思考中 · ' + n + 's</span>';
  }

  /** 完成态：整段写一次并恢复播报（这一次写入同时承担读屏播报） */
  function renderCompletedText(text) {
    popupPhase = POPUP_PHASE.DONE;
    clearPopupLoadingState();
    hideLongWaitHint();
    hideErrorBar();
    const popup = document.getElementById('ai-translator-popup');
    if (popup) popup.classList.remove('has-error');
    const el = popupTextEl();
    if (!el) return;
    el.classList.remove('is-partial');
    setResultBusy(false);
    el.innerHTML = safeFormatText(text);
  }

  function showErrorBar(message) {
    const bar = popupErrorBarEl();
    if (!bar) return;
    const msg = bar.querySelector('.translator-errorbar__msg');
    if (msg) msg.textContent = '❌ ' + String(message || '翻译失败');
    bar.hidden = false;
  }

  function hideErrorBar() {
    const bar = popupErrorBarEl();
    if (!bar) return;
    bar.hidden = true;
    const msg = bar.querySelector('.translator-errorbar__msg');
    if (msg) msg.textContent = '';
  }

  var popupCache = CacheContext.create();
  popupCache.bind(chrome.storage.sync);

  // 请求代际：判定异步结果是否仍属于当前请求（选中 A→选中 B 时丢弃 A 的迟到结果）
  var popupGeneration = RequestGeneration.create();

  // 流式翻译长连接：与后台一对一，按请求标识接收「增量 / 完成 / 错误」。
  // 建连失败或连接断开时，requestTranslationStream 会降级到原有一次性消息通道。
  var streamClient = StreamChannel.createClient({
    connect: function () {
      return chrome.runtime.connect({ name: StreamChannel.PORT_NAME });
    }
  });
  // 共享客户端：page-translate.js（区块/PDF 预取）直接复用这一条长连接。
  // 同一隔离世界里再建一条会绕过这里的在途表与取消语义（预取与弹窗请求各持一份
  // requestId 序列、断开/取消互不感知），也没有必要开两条端口。
  // 加载顺序保证本文件先于 page-translate.js（manifest content_scripts 与 pdf-viewer.html 都是）。
  window.__aiTranslatorStreamClient = streamClient;

  // 弹窗自己的在途请求句柄：关闭弹窗时只中止它们。
  // 不能用 streamClient.cancelAll()——同一条长连接上还跑着**预取**请求，
  // 用户点了图标正好要接续那次预取时，cancelAll 会把它一起中止（客户端本地
  // 立刻以 cancelled 结算 → 静默 → 弹窗永远停在「正在翻译...」）。
  var popupStreamRequests = new Set();

  function trackPopupStreamRequest(handle) {
    if (!handle) return handle;
    popupStreamRequests.add(handle);
    var forget = function () { popupStreamRequests.delete(handle); };
    handle.promise.then(forget, forget);
    return handle;
  }

  function cancelPopupStreamRequests() {
    var handles = Array.from(popupStreamRequests);
    popupStreamRequests.clear();
    handles.forEach(function (handle) {
      try {
        handle.cancel();
      } catch (e) {
        // 已结算：取消是幂等的
      }
    });
  }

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
        uiTheme: DEFAULT_CONFIG.uiTheme,
        fontSize: DEFAULT_CONFIG.fontSize,
        popupWidth: DEFAULT_CONFIG.popupWidth,
        popupHeight: DEFAULT_CONFIG.popupHeight,
        popupBorderColor: DEFAULT_CONFIG.popupBorderColor,
        popupBorderWidth: DEFAULT_CONFIG.popupBorderWidth,
        translationMode: DEFAULT_CONFIG.translationMode,
        apiKey: DEFAULT_CONFIG.apiKey,
        targetLanguage: DEFAULT_CONFIG.targetLanguage,
        streamOutput: DEFAULT_CONFIG.streamOutput,
        prefetchTranslation: DEFAULT_CONFIG.prefetchTranslation
      });
      // 弹窗位置存 storage.local（拖动持久化，无需跨设备同步）
      const local = await chrome.storage.local.get({ popupPos: null });
      userConfig.fontSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, result.fontSize));
      userConfig.popupWidth = Math.max(MIN_POPUP_WIDTH, Math.min(MAX_POPUP_WIDTH, result.popupWidth));
      userConfig.popupHeight = result.popupHeight || 0;
      // 软糖主题迁移：v1.8 及以前的默认深蓝边框在新主题里太突兀，
      // 没自定义过边框色的用户跟随新默认奶油色（改过其他颜色的用户不受影响）
      if (result.popupBorderColor === '#1a365d') result.popupBorderColor = DEFAULT_CONFIG.popupBorderColor;
      userConfig.popupBorderColor = result.popupBorderColor;
      // UI 主题（'candy' | 'glass'），脏值归一化避免注入怪主题
      userConfig.uiTheme = result.uiTheme === 'glass' ? 'glass' : 'candy';
      userConfig.popupBorderWidth = result.popupBorderWidth || DEFAULT_CONFIG.popupBorderWidth;
      userConfig.popupPos = local.popupPos || null;
      // 同步翻译模式相关字段，使 currentEffectiveMode() 实时反映用户设置
      userConfig.translationMode = result.translationMode || DEFAULT_CONFIG.translationMode;
      userConfig.apiKey = result.apiKey || '';
      userConfig.streamOutput = result.streamOutput !== false;
      userConfig.prefetchTranslation = result.prefetchTranslation !== false;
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
      // 边框颜色只在软糖主题生效：玻璃主题的白色描边是主题设计的一部分，
      // 不被用户配置的糖果色边框盖掉（边框宽窄两个主题都生效）
      if (userConfig.uiTheme === 'glass') {
        popup.style.removeProperty('border-color');
      } else {
        popup.style.borderColor = userConfig.popupBorderColor;
      }
      popup.style.borderWidth = userConfig.popupBorderWidth + 'px';
      const textEl = popup.querySelector('.translated-text');
      if (textEl) {
        textEl.style.fontSize = userConfig.fontSize + 'px';
        textEl.style.lineHeight = '1.7';
        // 正文色不再走 inline style：软糖主题的正文色/深色主题切换统一由
        // translator-popup.css 管理（此前 inline important 会压过深色主题规则）
      }
    }
    // 弹窗外的语言标签跟随设置变化（弹窗不存在时也要更新，下次打开直接正确）
    updateLangButton();
  }

  /**
   * 把主题应用到已存在的弹窗/划词圆钮上（设置页切主题时不用重开弹窗）
   */
  function applyPopupTheme() {
    const popup = document.getElementById('ai-translator-popup');
    if (popup) popup.setAttribute('data-theme', userConfig.uiTheme);
    if (selectionIcon) selectionIcon.setAttribute('data-theme', userConfig.uiTheme);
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
      if (changes.targetLanguage) {
        userConfig.targetLanguage = changes.targetLanguage.newValue || DEFAULT_CONFIG.targetLanguage;
      }
      if (changes.uiTheme) {
        userConfig.uiTheme = changes.uiTheme.newValue === 'glass' ? 'glass' : 'candy';
        applyPopupTheme();
      }
      if (changes.translationMode) {
        userConfig.translationMode = changes.translationMode.newValue || DEFAULT_CONFIG.translationMode;
      }
      if (changes.apiKey) {
        userConfig.apiKey = changes.apiKey.newValue || '';
      }
      // 流式输出开关：关闭后立刻生效（下一次请求走一次性返回路径）
      if (changes.streamOutput) {
        userConfig.streamOutput = changes.streamOutput.newValue !== false;
      }
      // 预翻译开关：关闭后立刻生效（下一次图标出现不再预取）
      if (changes.prefetchTranslation) {
        userConfig.prefetchTranslation = changes.prefetchTranslation.newValue !== false;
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
    // 点到译文/原文文本区域允许选择文本，不触发拖动
    if (e.target.closest('.translated-text, .translator-src')) return;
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

  // ==================== 预取（选区图标出现即预取） ====================
  // 触发点只有「图标出现的那一刻」：用户在这 ~5 秒决策窗口里做决定，引擎先跑。
  // 预算：预取并发 2 路（PrefetchPolicy.MAX_CONCURRENCY），用户真实请求永远优先。
  // 共享限流器：区块/PDF 预取（page-translate.js）取到的是同一个实例，
  // 保证「预取最多两路」是全页预算而不是每处各两路
  var prefetchLimiter = PrefetchPolicy.getSharedLimiter();
  var activePrefetch = null; // { text, cancel() }
  // 本页预取尝试的状态机：进行中不重复发车；**成功才永久去重**（已完成的文本再「命中」
  // 一次会让未点击的预取产物在缓存读路径被提升落盘）；取消/失败必须释放，
  // 否则用户再次选中同一段文本就永远不再预取。
  var prefetchAttempts = PrefetchPolicy.createPrefetchGuard();

  function cancelActivePrefetch() {
    if (!activePrefetch) return;
    var handle = activePrefetch;
    activePrefetch = null;
    try {
      handle.cancel();
    } catch (e) {
      // 请求已结算：取消是幂等的
    }
  }

  /**
   * 用户已经动手翻译这段文本：领取当前预取句柄（不取消在途请求），
   * 排队中的预取提到队首——点击永远优先于预取。
   * @returns {boolean} 是否领到了同一段文本的预取
   */
  function adoptActivePrefetch(text) {
    if (!activePrefetch || activePrefetch.text !== text) return false;
    prefetchLimiter.bump(text);
    activePrefetch = null;
    return true;
  }

  /**
   * 图标出现即预取（用户不点也发）。三条门控由 PrefetchPolicy.decide 单点判定：
   * 开关 / **实际生效**模式（远程无 Key 时实际跑本地，不能预取）/ 码点 ≤ 100。
   *
   * 失败完全静默：不弹提示、不写错误态、不打印用户文本（只有用户主动发起的请求失败才提示）。
   * 产物走缓存上下文的 memoryOnly 通道：只进内存，用户点击命中后才提升为正式条目落盘。
   */
  function startSelectionPrefetch(text) {
    cancelActivePrefetch();

    var decision = PrefetchPolicy.decide({
      enabled: userConfig.prefetchTranslation !== false,
      mode: currentEffectiveMode(),
      text: text
    });
    if (!decision.prefetch) {
      // 只记原因，不记用户文本
      debugLog('[AI Translator] Prefetch skipped: ' + decision.reason);
      return;
    }
    var attempt = prefetchAttempts.begin(text);
    if (attempt === null) return;

    var state = { cancelled: false, request: null };
    var promise = popupCache.withCache(text, function () {
      // 预取受并发预算约束；排队期间被取消时不再发车（不白烧配额）
      return prefetchLimiter.run(function () {
        if (state.cancelled) {
          var abortError = new Error('预取已取消');
          abortError.cancelled = true;
          throw abortError;
        }
        // 用长连接 request() 而不是 translate()：只有它给出 { requestId, cancel } 句柄
        state.request = streamClient.request(text, {});
        return state.request.promise.then(function (response) {
          if (!response || !response.translation) throw new Error('翻译结果为空');
          return response.translation;
        });
      }, { key: text });
    }, { memoryOnly: true });

    activePrefetch = {
      text: text,
      cancel: function () {
        state.cancelled = true;
        if (state.request) {
          state.request.cancel();
          return;
        }
        // 还在限流器队列里（没发车）：同步作废缓存上下文里登记的在途条目。
        // 只改本地 cancelled 标志是不够的——用户随后对同一段文本的真实请求会接续
        // 这条注定抛 cancelled 的在途 Promise，弹窗会停在进行中直到看门狗。
        popupCache.forgetInFlight(text);
      }
    };

    // 预取失败完全静默：不提示、不写错误态（未处理拒绝也不得冒到控制台）。
    // 只有成功才永久去重；取消/失败释放本次尝试，下次选中同一段还能再预取。
    promise.then(function () {
      prefetchAttempts.succeed(text, attempt);
    }).catch(function () {
      prefetchAttempts.fail(text, attempt);
    });
  }

  function createSelectionIcon(text, x, y) {
    removeSelectionIcon();
    pendingTranslateText = text;

    const icon = document.createElement('div');
    icon.className = 'ai-translator-selection-icon';
    icon.textContent = '译';
    icon.setAttribute('data-theme', userConfig.uiTheme);
    icon.setAttribute('title', '翻译这段');
    icon.setAttribute('role', 'button');
    icon.setAttribute('aria-label', '翻译选中的文字');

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

    // 图标已经出现 → 用户可能随时点，先把这段短文本翻好（失败静默）
    startSelectionPrefetch(text);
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
    // 图标消失（超时 / 点击空白 / 弹窗关闭）或被新选中取代：真中止在途预取
    cancelActivePrefetch();
    pendingTranslateText = '';
  }

  function triggerTranslationFromIcon() {
    const text = pendingTranslateText;
    // 点击即消费本次预取：先把句柄交出去，removeSelectionIcon 就不会把它取消；
    // 还没翻完的那次请求由缓存同键在途去重接续，点击绝不会再发第二次请求
    adoptActivePrefetch(text);
    removeSelectionIcon();
    translateTextDirectly(text);
  }

  /**
   * 直接翻译指定文本并弹出翻译窗口
   * 提取出来便于复用：selection icon 点击、扩展页面选中文本、右键菜单翻译选中内容
   */
  function translateTextDirectly(text) {
    if (!text || text.length < 2) return;

    const cachedResult = popupCache.getCache(text, { mode: currentEffectiveMode() });
    if (cachedResult) {
      createTranslatorPopup(text);
      renderCompletedText(cachedResult);
      // createTranslatorPopup 开头的 closeExistingPopup 会清空 selectedText，须在其后补记，
      // 否则「重新翻译」按钮和同文本去重都会拿到空串
      selectedText = text;
      return;
    }

    createTranslatorPopup(text);
    // 同上：先建弹窗再记原文（create 开头的关闭逻辑会抹掉此前写入的值）
    selectedText = text;
    const token = popupGeneration.begin();
    const writer = createPopupDeltaWriter(token);
    translateWithCache(text, writer)
      .then(({ translation }) => {
        if (!popupGeneration.isCurrent(token)) return;
        writer.finish(translation);
      })
      .catch(error => {
        if (!popupGeneration.isCurrent(token)) return;
        writer.cancel();
        showTranslationError(error);
      });
  }

  /**
   * 缓存感知的翻译：LRU → 扩展存储持久层 → 网络请求（并回填）
   * 持久层命中让「刷新后」「跨站」都能复用同一份缓存；查询顺序只在这里维护。
   * handlers 为增量写入器（onDelta / onThinking），一次性通道路径不使用它。
   */
  async function translateWithCache(text, handlers) {
    let mode = currentEffectiveMode();
    const translation = await popupCache.withCache(text, function () {
      // 用户真实请求走限流器的优先通道：不占预取槽位，且排队中的预取给它让路
      return prefetchLimiter.run(function () {
        return requestTranslationStream(text, handlers, trackPopupStreamRequest).then(function (response) {
          if (response.mode) mode = response.mode;
          // 带出响应里的实际生效模式：执行期降级（偏好本地但页面不可注入）时按 remote 记账
          return { value: response.translation, mode: response.mode };
        });
      }, { user: true });
    }, { mode: mode });
    return { translation, mode };
  }

  /**
   * 重新翻译当前内容（弹窗底部「重新翻译」按钮）：
   * 刻意不走 translateWithCache——缓存命中只会原样返回旧译文；
   * 直接请求新结果并覆盖写回缓存（同键覆盖），后续选区/刷新都能拿到新译文。
   * 图片翻译弹窗没有该按钮（原图数据不保留），selectedText 是 🖼️ 标签时直接忽略。
   */
  function retranslateCurrent() {
    const popup = document.getElementById('ai-translator-popup');
    if (!popup || !selectedText || selectedText.indexOf('🖼️') === 0) return;

    // 先真中止上一轮在途请求（代际只丢弃迟到消息，后台 fetch 仍在白烧配额），
    // 再推进代际：本轮之前的迟到结果/增量都不能改写弹窗
    cancelPopupStreamRequests();
    const token = popupGeneration.begin();

    const textEl = popup.querySelector('.translated-text');
    if (textEl) {
      textEl.innerHTML = popupLoadingHTML();
    }

    startLoadingWatchdog();
    // 重试是新一轮进行中：清掉半截灰化/错误条/长耗时提示，重新计时
    beginPopupActivity();
    startLongWaitTimer();

    const writer = createPopupDeltaWriter(token);
    prefetchLimiter.run(function () {
      return requestTranslationStream(selectedText, writer, trackPopupStreamRequest);
    }, { user: true })
      .then((response) => {
        if (!popupGeneration.isCurrent(token)) return;
        // 重新翻译的产物按响应里的实际生效引擎记账（不按偏好模式）
        popupCache.setCache(selectedText, response.translation, { mode: response.mode });
        writer.finish(response.translation);
      })
      .catch(error => {
        if (!popupGeneration.isCurrent(token)) return;
        writer.cancel();
        showTranslationError(error);
      });
  }

  // ==================== 弹窗固定 + 原地更新 ====================
  function reusePopupForNewTranslation(text) {
    selectedText = text;
    // 新翻译开始：清掉上一轮的错误标记（玻璃主题顶部红条）
    const existingPopup = document.getElementById('ai-translator-popup');
    if (existingPopup) existingPopup.classList.remove('has-error');
    // 先真中止上一轮在途请求（只结算弹窗自己的句柄，不碰同一条连接上的预取），
    // 再推进代际：旧请求（无论成功或失败）都不能再改写弹窗
    cancelPopupStreamRequests();
    const token = popupGeneration.begin();

    // 清除旧定时器
    if (loadingTimer !== null) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }

    const popup = document.getElementById('ai-translator-popup');
    if (!popup) {
      // 弹窗不存在（异常情况），降级为正常创建
      const cached = popupCache.getCache(text, { mode: currentEffectiveMode() });
      if (cached) {
        createTranslatorPopup(text);
        renderCompletedText(cached);
      } else {
        createTranslatorPopup(text);
        const fallbackToken = popupGeneration.begin();
        const fallbackWriter = createPopupDeltaWriter(fallbackToken);
        translateWithCache(text, fallbackWriter)
          .then(({ translation }) => {
            if (!popupGeneration.isCurrent(fallbackToken)) return;
            fallbackWriter.finish(translation);
          })
          .catch(error => {
            if (!popupGeneration.isCurrent(fallbackToken)) return;
            fallbackWriter.cancel();
            showTranslationError(error);
          });
      }
      return;
    }

    const textEl = popup.querySelector('.translated-text');
    if (textEl) {
      textEl.innerHTML = popupLoadingHTML();
    }

    // 同步刷新原文气泡（新选区的内容）
    const srcEl = popup.querySelector('.translator-src');
    if (srcEl) {
      srcEl.hidden = false;
      srcEl.textContent = truncateForSrcBubble(text, userConfig.popupWidth);
    }

    // 文本路径恢复重新翻译按钮（图片翻译路径创建时会隐藏它）
    const retryBtn = popup.querySelector('#translator-retry-btn');
    if (retryBtn) retryBtn.hidden = false;

    startLoadingWatchdog();
    // 显式进行中状态 + 8 秒提示（与占位文案解耦）
    beginPopupActivity();
    startLongWaitTimer();

    // 检查缓存
    const cachedResult = popupCache.getCache(text, { mode: currentEffectiveMode() });
    if (cachedResult) {
      if (loadingTimer !== null) {
        clearTimeout(loadingTimer);
        loadingTimer = null;
      }
      renderCompletedText(cachedResult);
      return;
    }

    // 发起新翻译（含持久层命中；令牌已在本函数开头取得）
    const writer = createPopupDeltaWriter(token);
    translateWithCache(text, writer)
      .then(({ translation }) => {
        if (!popupGeneration.isCurrent(token)) return;
        writer.finish(translation);
      })
      .catch(error => {
        if (!popupGeneration.isCurrent(token)) return;
        writer.cancel();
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
    // 弹窗被关闭：作废在途请求，避免迟到结果重新渲染到下一个弹窗
    popupGeneration.invalidate();
    // 中止点之一：弹窗被关闭 → 通知后台真正中止**弹窗自己的**在途请求（不再白烧配额）。
    // 只结算这些句柄：同一条长连接上的预取请求不受影响（用户重新选中同一段文本时
    // 还能接续它），迟到的增量/完成也因代际失效不会写进 UI。
    cancelPopupStreamRequests();
    popupPhase = POPUP_PHASE.IDLE;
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
    clearLoadingWatchdog();
    selectedText = '';
    isPinned = false;
    document.removeEventListener('click', handleOutsideClick);
    removeSelectionIcon();
    // 归还焦点：键盘用户关闭弹窗后回到原来的位置
    if (popupReturnFocusEl && document.contains(popupReturnFocusEl)) {
      try { popupReturnFocusEl.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
    }
    popupReturnFocusEl = null;
  }

  // ==================== 弹窗内联图标 / 文案（软糖主题） ====================
  // 图标用内联 SVG（此前是 emoji，Windows/macOS 渲染差异大）；按钮文案由 JS 切换
  const POPUP_ICONS = {
    close: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    copy: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="3"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>',
    check: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    pin: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 3h6l1 7 3 3H5l3-3z"/></svg>',
    retry: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.85 1 6.57 2.57L21 8"/><path d="M21 3v5h-5"/></svg>',
    lang: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.2 9h17.6M3.2 15h17.6"/><path d="M12 3c2.6 2.7 2.6 15.3 0 18-2.6-2.7-2.6-15.3 0-18z"/></svg>'
  };

  // 目标语言代码 → 展示名（与设置页下拉一致的九种语言）
  const LANG_NAMES = {
    'zh-CN': '简体中文', 'zh-TW': '繁體中文', 'en': 'English', 'ja': '日本語',
    'ko': '한국어', 'fr': 'Français', 'de': 'Deutsch', 'es': 'Español', 'ru': 'Русский'
  };

  /**
   * 更新顶部「目标语言」小图标（图标常显，语言名放 title/aria-label，不再占正文空间）
   * @param {ParentNode} [root] - 传弹窗元素时查它内部（弹窗尚未挂进 DOM 时 getElementById 查不到）
   */
  function updateLangButton(root) {
    const chip = root
      ? root.querySelector('#translator-lang-btn')
      : document.getElementById('translator-lang-btn');
    if (chip) {
      const name = LANG_NAMES[userConfig.targetLanguage] || userConfig.targetLanguage;
      const label = '目标语言：' + name;
      chip.title = label;
      chip.setAttribute('aria-label', label);
    }
  }

  /**
   * 加载态内容：三颗弹跳软糖 + 文字。
   * 用 innerHTML 而非 textContent 写入（textContent 会把点点元素一并抹掉）；
   * 文字部分保持「正在翻译...」原样——8 秒耗时提示依赖 textContent 判断，不受影响。
   */
  function popupLoadingHTML(label) {
    return '<span class="translator-dots"><i></i><i></i><i></i></span>' +
      '<span class="translator-loading">' + (label || '正在翻译...') + '</span>';
  }

  /**
   * 原文气泡的截断：最多两行，按可视宽度估算（CJK/全角 = 2 个半角单位）。
   * 不用 -webkit-line-clamp——实测本机 Chromium 会把第 3 行的残影画进气泡。
   * @param {string} text - 原始选中文本
   * @param {number} popupWidth - 弹窗宽度（px），气泡内宽随它变化
   */
  function truncateForSrcBubble(text, popupWidth) {
    var clean = String(text).replace(/\s+/g, ' ').trim();
    // 气泡内宽 = 弹窗宽 - 弹窗左右 padding 28 - 气泡左右 padding 28 - 边框 4；
    // 估算偏保守（-64 再留余量），宁早截不出第三行
    var innerWidth = Math.max(80, popupWidth - 64);
    // 半角字符平均按 6.5px 估（12.5px 字号），偏保守只会截早不会截漏
    var unitsPerLine = Math.max(12, Math.floor(innerWidth / 6.5));
    var maxUnits = unitsPerLine * 2 - 2; // 两行，末尾留省略号
    var units = 0;
    for (var i = 0; i < clean.length; i++) {
      units += clean.charCodeAt(i) > 0x2E7F ? 2 : 1;
      if (units > maxUnits) return clean.slice(0, i) + '…';
    }
    return clean;
  }

  // ==================== 复制到剪贴板 ====================
  /**
   * 复制译文到剪贴板：Clipboard API 优先，任何缺失 / 同步抛错 / 异步拒绝都落到
   * document.execCommand('copy') 兜底（http 页面、无权限、API 被禁用等场景）。
   * 整个流程不得向点击处理器抛同步异常或留下未捕获拒绝。
   */
  function copyPopupText(textEl, onCopied) {
    const done = function () {
      if (typeof onCopied === 'function') onCopied();
    };
    const fallbackExecCopy = function () {
      try {
        const range = document.createRange();
        range.selectNodeContents(textEl);
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
        document.execCommand('copy');
        if (sel) sel.removeAllRanges();
        done();
      } catch (e) {
        // 兜底也不可用：静默失败，不中断点击处理器
      }
    };
    const tryBlobCopy = function () {
      try {
        const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
        if (!clipboard || typeof clipboard.write !== 'function' || typeof ClipboardItem === 'undefined') {
          fallbackExecCopy();
          return;
        }
        const blob = new Blob([textEl.textContent], { type: 'text/plain' });
        Promise.resolve(clipboard.write([new ClipboardItem({ 'text/plain': blob })]))
          .then(done)
          .catch(fallbackExecCopy);
      } catch (e) {
        fallbackExecCopy();
      }
    };
    try {
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        fallbackExecCopy();
        return;
      }
      Promise.resolve(clipboard.writeText(textEl.textContent))
        .then(done)
        .catch(tryBlobCopy);
    } catch (e) {
      // writeText 同步抛错（http 页面/无权限/API 被禁用）
      fallbackExecCopy();
    }
  }

  // ==================== 弹窗创建与管理 ====================
  function createTranslatorPopup(originalText, options) {
    const shouldFocus = !!(options && options.focus);
    closeExistingPopup();

    const popup = document.createElement('div');
    popup.id = 'ai-translator-popup';
    popup.className = 'ai-translator-popup';
    popup.style.width = userConfig.popupWidth + 'px';
    if (userConfig.popupHeight && userConfig.popupHeight > 0) {
      popup.style.height = userConfig.popupHeight + 'px';
    }
    // 边框颜色跟随主题：玻璃主题用主题白描边（同 applyPopupStyles 的注释）
    if (userConfig.uiTheme === 'glass') {
      popup.style.removeProperty('border-color');
    } else {
      popup.style.borderColor = userConfig.popupBorderColor;
    }
    popup.style.borderWidth = userConfig.popupBorderWidth + 'px';

    // 8 个 resize handle
    const edges = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
    let handlesHtml = '';
    for (const edge of edges) {
      handlesHtml += `<div class="translator-resize-handle" data-edge="${edge}"></div>`;
    }

    // 注意：不使用内联 style 属性（违反 chrome-extension:// 页面的 CSP style-src 'self'）
    // 字体大小等动态样式通过 createTranslatorPopup 后的 setProperty 设置
    popup.innerHTML = `
      ${handlesHtml}
      <div class="translator-header" title="按住拖动">
        <span class="translator-header-spacer"></span>
        <span class="translator-drag-indicator"></span>
        <span class="translator-actions">
          <span class="translator-icon-btn translator-lang-chip" id="translator-lang-btn" title="目标语言" aria-label="目标语言">${POPUP_ICONS.lang}</span>
          <button class="translator-icon-btn" id="translator-copy-btn" title="复制翻译结果" aria-label="复制翻译结果">${POPUP_ICONS.copy}</button>
          <button class="translator-icon-btn" id="translator-retry-btn" title="对结果不满意？重新翻译" aria-label="重新翻译">${POPUP_ICONS.retry}</button>
          <button class="translator-icon-btn" id="translator-pin-btn" title="固定弹窗" aria-label="固定弹窗" aria-pressed="false">${POPUP_ICONS.pin}</button>
          <button class="translator-icon-btn translator-icon-btn--close" id="translator-close-btn" title="关闭（Esc）" aria-label="关闭翻译窗口">${POPUP_ICONS.close}</button>
        </span>
      </div>
      <div class="translator-body">
        <div class="translator-src" id="translator-src" hidden></div>
        <div class="translator-row-out">
          <div class="translator-text translated-text" aria-live="polite" aria-atomic="true" aria-busy="true">${popupLoadingHTML()}</div>
        </div>
        <div class="translator-status" id="translator-status" hidden></div>
        <div class="translator-errorbar" id="translator-errorbar" hidden>
          <span class="translator-errorbar__msg"></span>
          <button type="button" class="translator-retry-action" id="translator-retry-action">重试</button>
        </div>
      </div>
    `;

    // 对话框语义：读屏软件识别为对话框，译文区 aria-live 播报更新
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-label', '翻译结果');
    popup.setAttribute('tabindex', '-1');
    // 主题皮肤（translator-popup.css 按 [data-theme="glass"] 覆盖软糖默认）
    popup.setAttribute('data-theme', userConfig.uiTheme);

    // 图片翻译等场景传入的是功能标签（🖼️ 开头）：不当作原文展示，也没有可重试的原文数据
    const isImageLabel = typeof originalText === 'string' && originalText.indexOf('🖼️') === 0;
    const srcEl = popup.querySelector('.translator-src');
    if (srcEl) {
      if (originalText && !isImageLabel) {
        srcEl.hidden = false;
        srcEl.textContent = truncateForSrcBubble(originalText, userConfig.popupWidth);
      } else {
        srcEl.hidden = true;
      }
    }

    // 重新翻译按钮：图片翻译没有保留原图，无法原地重试 → 隐藏
    const retryBtn = popup.querySelector('#translator-retry-btn');
    if (retryBtn) retryBtn.hidden = isImageLabel;

    // 通过 setProperty 设置动态样式（CSP 允许 JS 设置的 inline style，禁止 HTML 属性中的 inline style）
    const textEl = popup.querySelector('.translated-text');
    if (textEl) {
      textEl.style.setProperty('font-size', userConfig.fontSize + 'px');
      textEl.style.setProperty('line-height', '1.7');
    }
    // 语言标签：跟随设置里的目标语言（弹窗未挂进 DOM，须传 root）
    updateLangButton(popup);

    // 挂到 documentElement（html）而非 body：
    // PDF.js 的 #outerContainer 完全覆盖 body 且有独立 stacking context，
    // 弹窗挂到 body 会被遮挡。挂到 documentElement 可避开所有 body 内 stacking context。
    // 记录打开前的焦点元素，关闭时归还焦点
    popupReturnFocusEl = shouldFocus && document.activeElement && document.activeElement !== document.body
      ? document.activeElement
      : null;
    document.documentElement.appendChild(popup);
    if (shouldFocus) {
      try { popup.focus({ preventScroll: true }); } catch (e) { /* 老浏览器忽略 */ }
    }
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

    startLoadingWatchdog();
    // 显式进行中状态 + 8 秒提示（提示与占位文案解耦：任何增量到达后提示仍然有效）
    beginPopupActivity();
    startLongWaitTimer();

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

    // 固定按钮（软糖胶囊：固定 ↔ 已固定）
    const pinBtn = popup.querySelector('#translator-pin-btn');
    if (pinBtn) {
      pinBtn.addEventListener('mousedown', e => e.stopPropagation());
      const renderPin = function () {
        pinBtn.classList.toggle('pinned', isPinned);
        pinBtn.title = isPinned ? '取消固定' : '固定弹窗';
        pinBtn.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
        pinBtn.setAttribute('aria-label', pinBtn.title);
      };
      if (isPinned) renderPin();
      pinBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        isPinned = !isPinned;
        renderPin();
      });
    }

    // 复制按钮（软糖胶囊：复制 → 已复制）
    const copyBtn = popup.querySelector('#translator-copy-btn');
    if (copyBtn) {
      copyBtn.addEventListener('mousedown', e => e.stopPropagation());
      // 无文字按钮：复制成功把图标临时换成对勾（title 同步，读屏也拿得到）
      const flashCopied = function () {
        copyBtn.classList.add('copied');
        copyBtn.innerHTML = POPUP_ICONS.check;
        copyBtn.title = '已复制';
        copyBtn.setAttribute('aria-label', '已复制');
      };
      const resetCopy = function () {
        copyBtn.classList.remove('copied');
        copyBtn.innerHTML = POPUP_ICONS.copy;
        copyBtn.title = '复制翻译结果';
        copyBtn.setAttribute('aria-label', '复制翻译结果');
      };
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const textEl = popup.querySelector('.translated-text');
        if (textEl) {
          copyPopupText(textEl, function () {
            flashCopied();
            setTimeout(resetCopy, 1200);
          });
        }
      });
    }

    // 重新翻译按钮：绕过缓存再请求一次（结果不理想时换一个）
    const retryBtnEl = popup.querySelector('#translator-retry-btn');
    if (retryBtnEl) {
      retryBtnEl.addEventListener('mousedown', e => e.stopPropagation());
      retryBtnEl.addEventListener('click', (e) => {
        e.stopPropagation();
        retranslateCurrent();
      });
    }

    // 错误条内的「重试」：半截译文被打断后，一次点击在原窗口重新开始
    const retryActionEl = popup.querySelector('#translator-retry-action');
    if (retryActionEl) {
      retryActionEl.addEventListener('mousedown', e => e.stopPropagation());
      retryActionEl.addEventListener('click', (e) => {
        e.stopPropagation();
        retranslateCurrent();
      });
    }

    // 关闭按钮：显式关闭（固定状态同样生效）
    const closeBtn = popup.querySelector('#translator-close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('mousedown', e => e.stopPropagation());
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeExistingPopup();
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
  /**
   * 记下真实生效的翻译模式，使后续缓存键实时反映实际引擎
   * （本地失败降级到远程时不能继续按旧模式记账）
   */
  function applyResponseMode(mode) {
    if (!mode) return;
    userConfig.translationMode = mode === TRANSLATION_MODE.LOCAL
      ? TRANSLATION_MODE.LOCAL
      : TRANSLATION_MODE.REMOTE;
  }

  /** 一次性消息通道：保留给非流式调用方与长连接不可用时的降级路径 */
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
    applyResponseMode(response.mode);

    return {
      translation: response.translation,
      mode: response.mode || currentEffectiveMode()
    };
  }

  /**
   * 流式翻译入口（长连接）：增量通过 onDelta 逐片回调、「思考中 · Ns」通过 onThinking、
   * 完成时 resolve 完整译文。
   *
   * 三条硬约束：
   *  - 「流式输出」开关关闭时直接走一次性通道（旧路径保持可用）；
   *  - 只有传输层失败且**尚未渲染任何增量**时才降级到一次性通道——
   *    已有半截还重发会在结果区出现重复文本（也白烧配额）；
   *  - 后台返回的翻译错误原样抛出（带 partial / cancelled），绝不偷偷重发。
   */
  async function requestTranslationStream(text, handlers, onRequest) {
    const onDelta = handlers && typeof handlers.onDelta === 'function' ? handlers.onDelta : null;
    const onThinking = handlers && typeof handlers.onThinking === 'function' ? handlers.onThinking : null;

    // 开关关闭：请求不带 stream、后台不发增量，UI 一次性渲染（与改造前一致）
    if (userConfig.streamOutput === false) {
      return requestTranslation(text);
    }

    let sawDelta = false;
    try {
      const request = streamClient.request(text, {
        onDelta: onDelta ? function (delta) { sawDelta = true; onDelta(delta); } : null,
        onThinking: onThinking
      });
      // 登记句柄：关闭弹窗/重新翻译时可以只中止弹窗自己的请求（见 cancelPopupStreamRequests）
      if (typeof onRequest === 'function') onRequest(request);
      const response = await request.promise;
      applyResponseMode(response.mode);
      if (!response.translation) {
        throw new Error('翻译结果为空');
      }
      return {
        translation: response.translation,
        mode: response.mode || currentEffectiveMode()
      };
    } catch (error) {
      if (error && error.cancelled) throw error;    // 主动中止：静默（不提示用户）
      if (!error || error.transport !== true) throw error;
      if (sawDelta) throw error;                    // 已有半截：不得重发（会重复渲染）
      debugLog('[AI Translator] Stream channel unavailable, fallback to one-shot:', error.message);
      return requestTranslation(text);
    }
  }

  /**
   * 建立一次弹窗翻译的增量写入器：
   *  - 增量按 50ms 节流合并写入（分片密集到达时不会每片重排一次 DOM）
   *  - 流式期间结果区标记忙碌、暂停逐次播报，并显示细竖线光标
   *  - finish 整段写一次并恢复播报（这一次同时承担读屏播报，只念一遍）
   *  - 每个增量/完成都核对代际令牌：迟到的分片不得写进新弹窗
   */
  function createPopupDeltaWriter(token) {
    const buffer = DeltaBuffer.create({
      interval: 50,
      onRender: function (text) {
        if (!popupGeneration.isCurrent(token)) return;
        if (!text) return;
        popupPhase = POPUP_PHASE.STREAMING;
        const el = popupTextEl();
        if (el) el.innerHTML = safeFormatText(text) + STREAM_CURSOR_HTML;
      }
    });
    return {
      onDelta: function (delta) { buffer.push(delta); },
      onThinking: function (seconds) {
        if (!popupGeneration.isCurrent(token)) return;
        showThinking(seconds);
      },
      finish: function (finalText) {
        if (!popupGeneration.isCurrent(token)) {
          buffer.cancel();
          return;
        }
        // 丢弃未触发的合并窗口，直接写最终整段：避免「光标态」先写一次再被覆盖，
        // 也不会让读屏软件听到两遍
        buffer.cancel();
        renderCompletedText(finalText);
      },
      cancel: function () { buffer.cancel(); }
    };
  }

  /** 清理弹窗加载态（看门狗/8s 提示/上一轮错误标记），不重写译文区 */
  function clearPopupLoadingState() {
    clearLoadingWatchdog();
    if (loadingTimer !== null) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }
  }

  function showTranslationError(error) {
    // 主动中止（弹窗关闭/连接断开/被新选中取代）：静默，不弹错误条
    if (error && error.cancelled) return;
    popupPhase = POPUP_PHASE.ERROR;
    clearPopupLoadingState();
    const popup = document.getElementById('ai-translator-popup');
    if (!popup) return;

    // 玻璃主题的顶部光条随错误变红（软糖主题无此元素，类名不影响）
    popup.classList.add('has-error');
    const translatedTextEl = popup.querySelector('.translated-text');
    if (!translatedTextEl) return;

    // 流式中途失败：已渲染的半截留在原处（灰化、仍可选中复制），下方出现错误条 +「重试」。
    // 半截只存在于界面，不写缓存（缓存只在成功 resolve 时回填）。
    const partial = error && typeof error.partial === 'string' ? error.partial.trim() : '';
    setResultBusy(false);
    if (partial) {
      translatedTextEl.classList.add('is-partial');
      translatedTextEl.innerHTML = safeFormatText(partial);
      showErrorBar(error.message);
      return;
    }
    translatedTextEl.classList.remove('is-partial');
    hideErrorBar();
    translatedTextEl.innerHTML = `<span class="translator-error">❌ ${safeFormatText(error.message)}</span>`;
  }

  // ==================== 事件处理 ====================
  function handleMouseUp(event) {
    // 只响应真实用户手势：页面脚本可以用「程序化选区 + 合成 mouseup」在用户没点的情况下
    // 触发一次 ≤100 码点的预取外发（消耗用户配额）。合成事件的 isTrusted 恒为 false。
    if (!event || event.isTrusted !== true) return;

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

      // 记录已处理的文本，防止同一文本重复触发
      // 注意：不输出选中文本（用户内容不进控制台）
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
      // 快捷键/右键菜单也是用户主动翻译：领取同一段文本的预取，别把它取消掉
      adoptActivePrefetch(text);

      const cachedResult = popupCache.getCache(text, { mode: currentEffectiveMode() });
      if (cachedResult) {
        debugLog('[AI Translator] Cache hit (shortcut)');
        createTranslatorPopup(text);
        renderCompletedText(cachedResult);
        sendResponse({ success: true, cached: true });
        return;
      }

      createTranslatorPopup(text, { focus: true });
      const token = popupGeneration.begin();
      const writer = createPopupDeltaWriter(token);
      translateWithCache(text, writer)
        .then(({ translation, mode }) => {
          if (!popupGeneration.isCurrent(token)) {
            sendResponse({ success: false, stale: true });
            return;
          }
          writer.finish(translation);
          sendResponse({ success: true, translation, mode });
        })
        .catch(error => {
          if (!popupGeneration.isCurrent(token)) {
            sendResponse({ success: false, stale: true });
            return;
          }
          writer.cancel();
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
  // image-translate.js 直接调用 window.__aiTranslatorShowImage*（同一 content script
  // 世界，无 IPC 往返）；CustomEvent 兜底路径已删除。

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
      // 只提升层级：布局模式由样式表唯一决定（flex 列 + 译文区内部滚动）
      popup.style.setProperty('z-index', '2147483647', 'important');
    }
    return popup;
  }

  window.__aiTranslatorShowImagePopup = function (translation, mode) {
    debugLog('[AI Translator] __aiTranslatorShowImagePopup called, translation length:', translation ? translation.length : 0);
    // 翻译完成，清除 loading 标志，允许关闭弹窗
    isImageTranslating = false;
    const label = '🖼️ 图片选区翻译';
    selectedText = label;
    // 复用已有弹窗，避免 remove+create 闪烁
    const popup = ensureImagePopupExists();
    if (translation) {
      renderCompletedText(translation);
      if (mode) {
        popupCache.setCache(label, translation);
      }
    }
  };

  window.__aiTranslatorShowImageError = function (errorMsg) {
    debugLog('[AI Translator] __aiTranslatorShowImageError called:', errorMsg);
    // 翻译失败，清除 loading 标志，允许关闭弹窗
    isImageTranslating = false;
    const label = '🖼️ 图片选区翻译';
    selectedText = label;
    // 复用已有弹窗，避免 remove+create 闪烁
    ensureImagePopupExists();
    showTranslationError(new Error(errorMsg));
  };

  window.__aiTranslatorShowImageLoading = function () {
    debugLog('[AI Translator] __aiTranslatorShowImageLoading called');
    // 设置 loading 标志：翻译进行中，禁止点击空白关闭弹窗
    isImageTranslating = true;
    // 图片翻译同样受看门狗保护（60s 请求预算之上）
    startLoadingWatchdog();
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
      const textEl = popup.querySelector('.translated-text');
      if (textEl) {
        textEl.innerHTML = popupLoadingHTML('🖼️ 正在识别图片并翻译...');
      }
      debugLog('[AI Translator] Loading popup shown immediately, isImageTranslating:', isImageTranslating);
    }
  };

  debugLog('[AI Translator] Event listeners attached (capture phase), image popup APIs exposed');
}
