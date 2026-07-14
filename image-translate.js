/**
 * Image Translate - 图片选区翻译（扫描件 PDF / 图片 OCR 翻译）
 *
 * 用户通过 FAB 菜单 / Alt+Shift+I / 右键菜单「图片选区翻译」进入截图选区模式：
 * 1. 页面变暗，鼠标变十字
 * 2. 按住左键拖拽画矩形（蓝色虚线 + 角点 handle，类似 Photoshop 选框）
 * 3. 松开后自动截图选区内容
 * 4. 灰度化 + 压缩到 ≤1568px + JPEG 85%
 * 5. 发送到 background.js 调用多模态 LLM 进行 OCR + 翻译
 * 6. 译文通过自定义事件交给 content.js 的弹窗显示（复用拖动/缩放/复制/固定）
 *
 * 截图策略：
 * - PDF viewer：精准截 PDF.js canvas 内容（遍历 canvas 元素，按选区裁剪）
 * - 普通网页：用 html2canvas 思路，但因不能引入库，改为提示用户该功能在普通网页受限
 *   （实际实现：遍历选区内的 canvas/img 元素，或退化为整页截图）
 */

(function () {
  if (window.aiImageTranslateLoaded) return;
  window.aiImageTranslateLoaded = true;

  var LOG_PREFIX = '[AI Translator][Image]';
  var MAX_IMAGE_DIMENSION = 1568; // OpenAI Vision 上限
  var JPEG_QUALITY = 0.85;
  var MIN_SELECTION_SIZE = 20; // 选区最小尺寸（px），小于此值视为误触

  // ==================== 选区模式状态 ====================
  var pickerActive = false;
  var overlay = null;          // 全屏遮罩（页面变暗）
  var selectionBox = null;     // 选区矩形（蓝色虚线 + 角点）
  var startX = 0, startY = 0;  // 鼠标按下起点
  var isDragging = false;

  // ==================== 进入 / 退出选区模式 ====================

  function enterImagePickerMode() {
    if (pickerActive) return;
    pickerActive = true;

    console.log(LOG_PREFIX, 'Entering image picker mode...');

    // 创建全屏遮罩（页面变暗）
    // 挂到 documentElement 而非 body：PDF.js 的 #outerContainer 完全覆盖 body
    // 且有独立 stacking context，挂到 body 会被遮挡
    overlay = document.createElement('div');
    overlay.className = 'ai-image-picker-overlay';
    document.documentElement.appendChild(overlay);
    console.log(LOG_PREFIX, 'Overlay created, display:', overlay.style.display, 'size:', overlay.offsetWidth + 'x' + overlay.offsetHeight);

    // 创建选区矩形（默认隐藏，拖拽时显示）
    selectionBox = document.createElement('div');
    selectionBox.className = 'ai-image-selection-box';
    selectionBox.style.display = 'none';
    // 4 个角点 handle
    var corners = ['nw', 'ne', 'sw', 'se'];
    for (var i = 0; i < corners.length; i++) {
      var handle = document.createElement('div');
      handle.className = 'ai-image-selection-handle ai-image-handle-' + corners[i];
      selectionBox.appendChild(handle);
    }
    document.documentElement.appendChild(selectionBox);

    // 禁用文本选择
    document.body.style.userSelect = 'none';

    // 监听事件（capture 阶段，确保 PDF.js 不拦截）
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('keydown', onKeyDown, true);

    console.log(LOG_PREFIX, 'Event listeners attached, pickerActive:', pickerActive);
    showToast('拖拽选择要翻译的区域，按 Esc 退出', 'info');
  }

  function exitImagePickerMode() {
    if (!pickerActive) return;
    pickerActive = false;
    isDragging = false;

    document.removeEventListener('mousedown', onMouseDown, true);
    document.removeEventListener('mousemove', onMouseMove, true);
    document.removeEventListener('mouseup', onMouseUp, true);
    document.removeEventListener('keydown', onKeyDown, true);

    if (overlay) {
      overlay.remove();
      overlay = null;
    }
    if (selectionBox) {
      selectionBox.remove();
      selectionBox = null;
    }
    document.body.style.userSelect = '';
    console.log(LOG_PREFIX, 'Image picker mode exited');
  }

  // ==================== 鼠标事件处理 ====================

  function onMouseDown(e) {
    if (!pickerActive) return;
    if (e.button !== 0) return; // 只响应左键

    // 只阻止默认行为，不 stopPropagation
    // （stopPropagation 在 capture 阶段会阻止 PDF.js 的事件，但 PDF.js 不需要响应选区模式的点击）
    e.preventDefault();

    isDragging = true;
    startX = e.clientX;
    startY = e.clientY;

    // 拖拽开始：隐藏 overlay，让 selection-box 的 box-shadow 接管遮罩效果
    // （避免 overlay 和 box-shadow 双重叠加导致选区外过暗）
    if (overlay) overlay.style.display = 'none';

    // 初始化选区位置
    selectionBox.style.left = startX + 'px';
    selectionBox.style.top = startY + 'px';
    selectionBox.style.width = '0px';
    selectionBox.style.height = '0px';
    selectionBox.style.display = 'block';

    console.log(LOG_PREFIX, 'Selection started at', startX, startY);
  }

  function onMouseMove(e) {
    if (!pickerActive || !isDragging) return;

    e.preventDefault();

    var currentX = e.clientX;
    var currentY = e.clientY;

    // 计算选区矩形（支持从右下往左上拖拽）
    var left = Math.min(startX, currentX);
    var top = Math.min(startY, currentY);
    var width = Math.abs(currentX - startX);
    var height = Math.abs(currentY - startY);

    selectionBox.style.left = left + 'px';
    selectionBox.style.top = top + 'px';
    selectionBox.style.width = width + 'px';
    selectionBox.style.height = height + 'px';
  }

  function onMouseUp(e) {
    if (!pickerActive || !isDragging) return;

    e.preventDefault();

    isDragging = false;

    var rect = selectionBox.getBoundingClientRect();
    var width = rect.width;
    var height = rect.height;

    console.log(LOG_PREFIX, 'Selection ended:', width + 'x' + height);

    // 选区太小，视为误触，不触发翻译
    if (width < MIN_SELECTION_SIZE || height < MIN_SELECTION_SIZE) {
      console.log(LOG_PREFIX, 'Selection too small, ignored:', width, 'x', height);
      // 隐藏选区，恢复 overlay，允许重新选
      selectionBox.style.display = 'none';
      if (overlay) overlay.style.display = 'block';
      return;
    }

    console.log(LOG_PREFIX, 'Selection completed:', {
      left: rect.left, top: rect.top, width: width, height: height
    });

    // 退出选区模式（选完即退）
    exitImagePickerMode();

    // 截图 + 翻译（async，不 await，让 loading 弹窗立即显示）
    console.log(LOG_PREFIX, 'Starting captureAndTranslate...');
    captureAndTranslate(rect);
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      exitImagePickerMode();
    }
  }

  // ==================== 截图核心 ====================

  /**
   * 截取选区内容并翻译
   * @param {DOMRect} rect - 选区的视口坐标
   */
  async function captureAndTranslate(rect) {
    // 第一步：同步显示 loading 弹窗（在任何 await 之前，确保立即显示）
    console.log(LOG_PREFIX, 'captureAndTranslate: showing loading popup immediately');
    if (typeof window.__aiTranslatorShowImageLoading === 'function') {
      window.__aiTranslatorShowImageLoading();
    } else {
      window.dispatchEvent(new CustomEvent('ai-translator:loading-image-popup', {
        detail: { sourceText: '🖼️ 图片选区翻译' }
      }));
    }

    // 强制重排，确保弹窗在 DOM 中立即渲染（不等待下一帧）
    // 这一步关键：避免 JS 执行到 await 时弹窗还没绘制到屏幕
    var popup = document.getElementById('ai-translator-popup');
    if (popup) {
      // 触发同步重排
      void popup.offsetHeight;
    }

    try {
      // 第二步：截图选区内容（异步，但 loading 弹窗已显示）
      console.log(LOG_PREFIX, 'captureAndTranslate: capturing selection...');
      var imageBase64 = await captureSelection(rect);
      console.log(LOG_PREFIX, 'Image captured, base64 length:', imageBase64.length);

      // 第三步：发送到 background 翻译
      console.log(LOG_PREFIX, 'captureAndTranslate: sending to background for translation...');
      var response = await chrome.runtime.sendMessage({
        action: 'translate-image',
        imageBase64: imageBase64
      });

      if (!response || response.success === false) {
        throw new Error(response ? response.error : '图片翻译请求无响应');
      }

      // 第四步：显示翻译结果
      console.log(LOG_PREFIX, 'captureAndTranslate: showing translation result');
      if (typeof window.__aiTranslatorShowImagePopup === 'function') {
        window.__aiTranslatorShowImagePopup(response.translation, response.mode || 'image');
      } else {
        window.dispatchEvent(new CustomEvent('ai-translator:show-image-popup', {
          detail: {
            sourceText: '🖼️ 图片选区翻译',
            translation: response.translation,
            mode: response.mode || 'image'
          }
        }));
      }

      console.log(LOG_PREFIX, 'Image translation completed');
    } catch (err) {
      console.error(LOG_PREFIX, 'Image translation failed:', err);
      if (typeof window.__aiTranslatorShowImageError === 'function') {
        window.__aiTranslatorShowImageError(err.message || '图片翻译失败');
      } else {
        window.dispatchEvent(new CustomEvent('ai-translator:show-image-popup', {
          detail: {
            sourceText: '🖼️ 图片选区翻译',
            error: err.message || '图片翻译失败'
          }
        }));
      }
    }
  }

  /**
   * 截取选区内容，返回 base64 编码的 JPEG
   * 策略：
   * 1. PDF viewer：遍历 PDF.js canvas，找到与选区相交的 canvas，按选区裁剪
   * 2. 普通网页：通过 background 的 chrome.tabs.captureVisibleTab 截取整个视口，
   *    再按选区裁剪（支持任意 DOM 区域，不依赖 canvas/img 元素）
   * 3. 兜底：尝试页面内的 canvas/img 元素
   *
   * @param {DOMRect} rect - 选区的视口坐标
   * @returns {Promise<string>} base64 编码的 JPEG（不含 data:image/jpeg;base64, 前缀）
   */
  async function captureSelection(rect) {
    // 1. 尝试 PDF.js canvas（PDF viewer 场景）
    var pdfCanvas = captureFromPdfCanvas(rect);
    if (pdfCanvas) {
      console.log(LOG_PREFIX, 'Captured from PDF canvas');
      return processCanvas(pdfCanvas);
    }

    // 2. 普通网页：通过 background 截取整个视口，再按选区裁剪
    //    这是普通网页最可靠的截图方案，支持任意 DOM 区域
    try {
      var captureResp = await chrome.runtime.sendMessage({ action: 'capture-tab' });
      if (captureResp && captureResp.success && captureResp.dataUrl) {
        console.log(LOG_PREFIX, 'Captured visible tab, cropping to selection...');
        var cropped = await cropDataUrl(captureResp.dataUrl, rect);
        return cropped;
      }
      console.warn(LOG_PREFIX, 'capture-tab failed:', captureResp ? captureResp.error : 'no response');
    } catch (e) {
      console.warn(LOG_PREFIX, 'capture-tab error:', e.message);
    }

    // 3. 兜底：尝试页面内的 canvas/img 元素
    var pageCanvas = captureFromPageElements(rect);
    if (pageCanvas) {
      console.log(LOG_PREFIX, 'Captured from page elements (fallback)');
      return processCanvas(pageCanvas);
    }

    throw new Error('截图失败：无法截取该区域。请确保页面已完全加载。');
  }

  /**
   * 将 dataUrl 图片按选区裁剪，灰度化+压缩后返回 base64
   * @param {string} dataUrl - PNG dataUrl（整个视口）
   * @param {DOMRect} rect - 选区的视口坐标
   * @returns {Promise<string>} base64 JPEG（不含前缀）
   */
  function cropDataUrl(dataUrl, rect) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        try {
          // captureVisibleTab 返回的是设备像素图，需要考虑 devicePixelRatio
          var dpr = window.devicePixelRatio || 1;
          var srcX = Math.round(rect.left * dpr);
          var srcY = Math.round(rect.top * dpr);
          var srcW = Math.round(rect.width * dpr);
          var srcH = Math.round(rect.height * dpr);

          // 边界保护
          srcX = Math.max(0, Math.min(img.width - 1, srcX));
          srcY = Math.max(0, Math.min(img.height - 1, srcY));
          srcW = Math.max(1, Math.min(img.width - srcX, srcW));
          srcH = Math.max(1, Math.min(img.height - srcY, srcH));

          var canvas = document.createElement('canvas');
          canvas.width = srcW;
          canvas.height = srcH;
          var ctx = canvas.getContext('2d');
          ctx.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, srcW, srcH);

          resolve(processCanvas(canvas));
        } catch (e) {
          reject(e);
        }
      };
      img.onerror = function () {
        reject(new Error('截图加载失败'));
      };
      img.src = dataUrl;
    });
  }

  /**
   * 从 PDF.js canvas 截取选区
   * PDF.js 每页渲染为一个 <canvas>，位于 #viewerContainer 内
   */
  function captureFromPdfCanvas(rect) {
    var canvases = document.querySelectorAll('#viewerContainer canvas, .pdfViewer canvas');
    if (canvases.length === 0) return null;

    // 找到与选区相交的 canvas（取面积最大的那个）
    var bestCanvas = null;
    var bestIntersectArea = 0;
    var bestCanvasRect = null;

    for (var i = 0; i < canvases.length; i++) {
      var canvas = canvases[i];
      var canvasRect = canvas.getBoundingClientRect();
      var intersect = getIntersection(rect, canvasRect);
      if (intersect && intersect.area > bestIntersectArea) {
        bestIntersectArea = intersect.area;
        bestCanvas = canvas;
        bestCanvasRect = canvasRect;
        bestIntersect = intersect;
      }
    }

    if (!bestCanvas || bestIntersectArea === 0) return null;

    // 计算选区在 canvas 内的坐标（考虑 canvas 的 CSS 缩放）
    var canvasWidth = bestCanvas.width;   // canvas 实际像素宽度
    var canvasHeight = bestCanvas.height; // canvas 实际像素高度
    var cssWidth = bestCanvasRect.width;  // CSS 显示宽度
    var cssHeight = bestCanvasRect.height;

    // CSS 坐标 → canvas 像素坐标的缩放比
    var scaleX = canvasWidth / cssWidth;
    var scaleY = canvasHeight / cssHeight;

    // 选区相对 canvas 左上角的偏移（CSS 坐标）
    var offsetX = bestIntersect.left - bestCanvasRect.left;
    var offsetY = bestIntersect.top - bestCanvasRect.top;

    // 转为 canvas 像素坐标
    var srcX = Math.round(offsetX * scaleX);
    var srcY = Math.round(offsetY * scaleY);
    var srcW = Math.round(bestIntersect.width * scaleX);
    var srcH = Math.round(bestIntersect.height * scaleY);

    // 边界保护
    srcX = Math.max(0, Math.min(canvasWidth - 1, srcX));
    srcY = Math.max(0, Math.min(canvasHeight - 1, srcY));
    srcW = Math.max(1, Math.min(canvasWidth - srcX, srcW));
    srcH = Math.max(1, Math.min(canvasHeight - srcY, srcH));

    console.log(LOG_PREFIX, 'PDF canvas capture:', {
      canvasSize: canvasWidth + 'x' + canvasHeight,
      cssSize: Math.round(cssWidth) + 'x' + Math.round(cssHeight),
      srcRect: srcX + ',' + srcY + ' ' + srcW + 'x' + srcH
    });

    // 创建临时 canvas 裁剪
    var out = document.createElement('canvas');
    out.width = srcW;
    out.height = srcH;
    var ctx = out.getContext('2d');
    ctx.drawImage(bestCanvas, srcX, srcY, srcW, srcH, 0, 0, srcW, srcH);
    return out;
  }

  var bestIntersect = null; // 临时存储，captureFromPdfCanvas 内赋值

  /**
   * 从页面普通 canvas/img 元素截取选区
   */
  function captureFromPageElements(rect) {
    // 收集选区内的 canvas 和 img
    var elements = document.querySelectorAll('canvas, img');
    var bestElement = null;
    var bestIntersectArea = 0;
    var bestElemRect = null;
    var bestIntersectElem = null;

    for (var i = 0; i < elements.length; i++) {
      var el = elements[i];
      var elRect = el.getBoundingClientRect();
      var intersect = getIntersection(rect, elRect);
      if (intersect && intersect.area > bestIntersectArea) {
        bestIntersectArea = intersect.area;
        bestElement = el;
        bestElemRect = elRect;
        bestIntersectElem = intersect;
      }
    }

    if (!bestElement || bestIntersectArea === 0) return null;

    // 只在选区主要覆盖该元素时才截图（交集 > 选区面积 50%）
    var selectionArea = rect.width * rect.height;
    if (bestIntersectArea < selectionArea * 0.5) return null;

    var out = document.createElement('canvas');
    var ctx = out.getContext('2d');

    if (bestElement.tagName === 'CANVAS') {
      // canvas 元素：直接 drawImage 裁剪
      var canvasWidth = bestElement.width;
      var canvasHeight = bestElement.height;
      var cssWidth = bestElemRect.width;
      var cssHeight = bestElemRect.height;
      var scaleX = canvasWidth / cssWidth;
      var scaleY = canvasHeight / cssHeight;

      var srcX = Math.round((bestIntersectElem.left - bestElemRect.left) * scaleX);
      var srcY = Math.round((bestIntersectElem.top - bestElemRect.top) * scaleY);
      var srcW = Math.round(bestIntersectElem.width * scaleX);
      var srcH = Math.round(bestIntersectElem.height * scaleY);

      srcX = Math.max(0, Math.min(canvasWidth - 1, srcX));
      srcY = Math.max(0, Math.min(canvasHeight - 1, srcY));
      srcW = Math.max(1, Math.min(canvasWidth - srcX, srcW));
      srcH = Math.max(1, Math.min(canvasHeight - srcY, srcH));

      out.width = srcW;
      out.height = srcH;
      ctx.drawImage(bestElement, srcX, srcY, srcW, srcH, 0, 0, srcW, srcH);
    } else {
      // img 元素：drawImage 会自动按原始尺寸绘制
      var naturalWidth = bestElement.naturalWidth || bestElement.width;
      var naturalHeight = bestElement.naturalHeight || bestElement.height;
      var cssW = bestElemRect.width;
      var cssH = bestElemRect.height;
      var sx = naturalWidth / cssW;
      var sy = naturalHeight / cssH;

      var ix = Math.round((bestIntersectElem.left - bestElemRect.left) * sx);
      var iy = Math.round((bestIntersectElem.top - bestElemRect.top) * sy);
      var iw = Math.round(bestIntersectElem.width * sx);
      var ih = Math.round(bestIntersectElem.height * sy);

      ix = Math.max(0, Math.min(naturalWidth - 1, ix));
      iy = Math.max(0, Math.min(naturalHeight - 1, iy));
      iw = Math.max(1, Math.min(naturalWidth - ix, iw));
      ih = Math.max(1, Math.min(naturalHeight - iy, ih));

      out.width = iw;
      out.height = ih;
      try {
        ctx.drawImage(bestElement, ix, iy, iw, ih, 0, 0, iw, ih);
      } catch (e) {
        // 跨源图片会触发 SecurityError，无法读取像素
        console.warn(LOG_PREFIX, 'Cross-origin image cannot be captured:', e.message);
        return null;
      }
    }

    return out;
  }

  /**
   * 计算两个矩形的交集
   * @returns {Object|null} { left, top, width, height, area } 或 null
   */
  function getIntersection(r1, r2) {
    var left = Math.max(r1.left, r2.left);
    var top = Math.max(r1.top, r2.top);
    var right = Math.min(r1.right, r2.right);
    var bottom = Math.min(r1.bottom, r2.bottom);

    if (right <= left || bottom <= top) return null;

    var width = right - left;
    var height = bottom - top;
    return {
      left: left, top: top, right: right, bottom: bottom,
      width: width, height: height, area: width * height
    };
  }

  // ==================== 图片预处理 ====================

  /**
   * 处理 canvas：灰度化 + 压缩尺寸 + 转 base64 JPEG
   * @param {HTMLCanvasElement} canvas - 原始截图 canvas
   * @returns {string} base64 编码的 JPEG（不含 data:image/jpeg;base64, 前缀）
   */
  function processCanvas(canvas) {
    var width = canvas.width;
    var height = canvas.height;

    // 1. 压缩尺寸：最长边 ≤ 1568px
    var maxDim = Math.max(width, height);
    if (maxDim > MAX_IMAGE_DIMENSION) {
      var scale = MAX_IMAGE_DIMENSION / maxDim;
      var newW = Math.round(width * scale);
      var newH = Math.round(height * scale);

      var scaled = document.createElement('canvas');
      scaled.width = newW;
      scaled.height = newH;
      var scaledCtx = scaled.getContext('2d');
      scaledCtx.drawImage(canvas, 0, 0, newW, newH);
      canvas = scaled;
      width = newW;
      height = newH;
    }

    // 2. 灰度化
    var ctx = canvas.getContext('2d');
    var imageData = ctx.getImageData(0, 0, width, height);
    var data = imageData.data;
    for (var i = 0; i < data.length; i += 4) {
      // ITU-R BT.601 加权平均：0.299R + 0.587G + 0.114B
      var gray = Math.round(data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
      data[i] = gray;
      data[i + 1] = gray;
      data[i + 2] = gray;
      // alpha 不变
    }
    ctx.putImageData(imageData, 0, 0);

    // 3. 转 base64 JPEG
    var dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    // 去掉 data:image/jpeg;base64, 前缀
    return dataUrl.substring('data:image/jpeg;base64,'.length);
  }

  // ==================== Toast（复用 page-translate.js 的样式）====================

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
      wordBreak: 'break-word'
    });
    document.documentElement.appendChild(toast);

    toastTimer = setTimeout(function () {
      if (toast.parentNode) toast.remove();
      toastTimer = null;
    }, 5000);
  }

  // ==================== 消息监听 ====================

  // 监听来自 background 的消息（右键菜单 / 快捷键触发）
  //
  // 两条投递路径都会到这里：
  //  - 普通网页：background 用 chrome.tabs.sendMessage，content script 上下文收到
  //  - PDF viewer（chrome-extension:// 页面）：background 用 chrome.runtime.sendMessage
  //    广播到所有扩展上下文，并带 _targetTabId。这里用 chrome.tabs.getCurrent()
  //    核对，避免多个 viewer 页同时进入选区模式。
  chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
    console.log(LOG_PREFIX, 'onMessage received:', request.action, '_targetTabId:', request._targetTabId);
    if (request.action === 'trigger-image-translate') {
      // 扩展页面广播路径：核对目标 tab
      if (request._targetTabId !== undefined) {
        // content script 里 getCurrent() 返回 undefined，会自动跳过该分支
        try {
          chrome.tabs.getCurrent(function (tab) {
            console.log(LOG_PREFIX, 'getCurrent tab:', tab ? tab.id : 'none', 'expected:', request._targetTabId);
            if (!tab || tab.id !== request._targetTabId) {
              console.log(LOG_PREFIX, 'Tab mismatch, skipping');
              sendResponse({ success: false, skipped: true });
              return;
            }
            console.log(LOG_PREFIX, 'Tab matched, entering image picker mode');
            enterImagePickerMode();
            sendResponse({ success: true });
          });
        } catch (e) {
          // 当前上下文无 tabs.getCurrent（极少见），直接放行
          console.log(LOG_PREFIX, 'getCurrent unavailable, entering directly:', e.message);
          enterImagePickerMode();
          sendResponse({ success: true });
        }
        return true; // 异步响应
      }
      console.log(LOG_PREFIX, 'No _targetTabId (content script path), entering image picker mode');
      enterImagePickerMode();
      sendResponse({ success: true });
      return true;
    }
    return false;
  });

  // 监听来自 page-translate.js FAB 菜单的自定义事件（同 content script 上下文，无 IPC 往返）
  window.addEventListener('ai-translator:trigger-image-picker', function () {
    enterImagePickerMode();
  });

  console.log(LOG_PREFIX, 'Script loaded');
})();
