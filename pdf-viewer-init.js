// 覆盖 PDF.js 默认资源路径（官方 viewer.html 假设 build/ 和 web/ 在上级目录，
// 但我们的 pdf-viewer.html 在扩展根目录，需要指向 vendor/pdfjs/）

// 同时拦截 ?file=... 参数：PDF.js 的 validateFileURL 会拒绝 chrome-extension://
// viewer 加载 file:// 等外源 URL。我们在 viewer.mjs 运行前把 file URL 取出、
// 从地址栏移除，等 PDF.js 初始化完成后再通过 fetch 拿到 ArrayBuffer，
// 用 PDFViewerApplication.open({ data, originalUrl }) 打开，从而绕过同源校验。
(function () {
  'use strict';

  // 从 sessionStorage 恢复去水印设置（页面刷新后保持）
  try {
    if (sessionStorage.getItem('__pdfRemoveWatermark') === 'true') {
      window.__pdfRemoveWatermark = true;
    }
  } catch (e) {}

  // ==================== 去水印（渲染后处理） ====================
  //
  // 背景：早前尝试在 vendored pdf.mjs 里跳过 /Artifact 标记内容，但实测（同一页开关前后
  // 非白像素数完全一致）证明该分支在真实渲染路径上没有生效，且只覆盖"规范打标"的水印；
  // 规格书里更常见的是普通灰色斜排水印（无任何标记）。
  //
  // 现在的做法：在页面渲染完成后对 canvas 做一次像素过滤 —— 把"足够浅且接近中性色"的
  // 像素刷白。正文是深色、图片是彩色，都会被保留；浅灰水印/表格细线会淡出。
  const WATERMARK_LUMA_THRESHOLD = 186;   // 0-255：高于此亮度才考虑是水印
  const WATERMARK_MAX_CHROMA = 26;        // RGB 最大通道差：越大越"彩色"，彩色不动

  function removeWatermarkFromCanvas(canvas) {
    if (!canvas || !canvas.width || !canvas.height) return 0;
    let ctx;
    try {
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    } catch (e) {
      return 0;
    }
    if (!ctx) return 0;
    let imageData;
    try {
      imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    } catch (e) {
      return 0; // 跨域污染画布等：静默跳过，不影响阅读
    }
    const d = imageData.data;
    let changed = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      if (max < WATERMARK_LUMA_THRESHOLD) continue;         // 深色正文/线条：保留
      if (max - min > WATERMARK_MAX_CHROMA) continue;       // 彩色（图片/Logo）：保留
      d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
      changed++;
    }
    if (changed) ctx.putImageData(imageData, 0, 0);
    return changed;
  }

  function applyWatermarkFilterToPage(pageNumber) {
    if (!window.__pdfRemoveWatermark) return;
    const page = document.querySelector('.page[data-page-number="' + pageNumber + '"]');
    const canvas = page && page.querySelector('canvas');
    if (!canvas) return;
    const changed = removeWatermarkFromCanvas(canvas);
    if (changed) console.info('[PDF viewer] watermark pixels cleared:', changed);
  }

  function hookWatermarkFilter() {
    const app = window.PDFViewerApplication;
    if (!app || !app.eventBus) return false;
    app.eventBus.on('pagerendered', function (evt) {
      if (!window.__pdfRemoveWatermark) return;
      // 渲染完成后再处理，避免被后续重绘覆盖
      setTimeout(function () {
        applyWatermarkFilterToPage(evt.pageNumber);
      }, 0);
    });
    // 已经在屏幕上的页（开关后刷新时首屏可能已渲染完）
    if (window.__pdfRemoveWatermark) {
      document.querySelectorAll('.page[data-page-number] canvas').forEach(function (_, idx) {
        applyWatermarkFilterToPage(idx + 1);
      });
    }
    return true;
  }

  // ==================== 高分辨率区域渲染（供图片/OCR 截图使用） ====================
  //
  // 内容脚本在隔离世界拿不到 PDFViewerApplication，只能去抠当前 canvas 的像素；
  // 而 canvas 分辨率 = 当前缩放，默认视口下正文只有 6–10px 高，OCR 基本靠猜；
  // 缩放后立刻框选还会抓到重渲染中的低清位图（实测 300×56 的选区只拿到 120×22）。
  //
  // 这里在页面主世界（本文件是 <script type="module">，属主世界）用 PDF.js 的
  // render(transform) 直接按指定倍率只渲染该矩形，再把 JPEG dataURL 放回 DOM 节点
  // （隔离世界与主世界共享 DOM，但不共享 JS 变量，所以用 textContent 传递）。
  // 用 documentElement 的 data-* 属性传递请求/结果：属性是 DOM 状态，跨世界可见，
  // 且不必往正文里塞隐藏节点（注入脚本禁止用内联样式改 display，见 popup-layout 守卫）。
  const HIRES_REQ_ATTR = 'data-ai-pdf-hires-req';
  const HIRES_OUT_ATTR = 'data-ai-pdf-hires-out';
  const HIRES_EVENT_IN = 'ai-translator:pdf-hires-request';
  const HIRES_EVENT_OUT = 'ai-translator:pdf-hires-result';
  const HIRES_MAX_DIM = 2000;

  async function renderHiResRegion(req) {
    const app = window.PDFViewerApplication;
    if (!app || !app.pdfDocument) throw new Error('viewer not ready');
    const pageNumber = req.pageNumber | 0;
    if (pageNumber < 1) throw new Error('bad pageNumber');
    const rect = req.rect || {};
    const baseScale = app.pdfViewer.currentScale || 1;
    // 倍率：让长边接近 HIRES_MAX_DIM，但限制在 1.5–3x，避免无意义的巨型图
    const longSide = Math.max(rect.width || 0, rect.height || 0) * baseScale;
    let factor = req.factor || 0;
    if (!factor) {
      factor = longSide > 0 ? Math.min(3, Math.max(1.5, HIRES_MAX_DIM / longSide)) : 2;
    }
    factor = Math.min(6, Math.max(1, factor));

    const page = await app.pdfDocument.getPage(pageNumber);
    const viewport = page.getViewport({ scale: baseScale * factor });
    const width = Math.max(1, Math.round((rect.width || 0) * factor));
    const height = Math.max(1, Math.round((rect.height || 0) * factor));
    if (width < 2 || height < 2) throw new Error('empty rect');

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);

    // transform 把视口坐标系平移到选区左上角，从而只画该矩形（内存与矩形成正比）
    await page.render({
      canvasContext: ctx,
      viewport: viewport,
      transform: [1, 0, 0, 1, -(rect.left || 0) * factor, -(rect.top || 0) * factor],
      background: 'rgb(255,255,255)'
    }).promise;

    if (window.__pdfRemoveWatermark) {
      try { removeWatermarkFromCanvas(canvas); } catch (e) {}
    }
    return { ok: true, dataUrl: canvas.toDataURL('image/jpeg', 0.92), width: width, height: height, factor: factor };
  }

  document.addEventListener(HIRES_EVENT_IN, async function () {
    const root = document.documentElement;
    root.removeAttribute(HIRES_OUT_ATTR);
    let payload;
    try {
      const req = JSON.parse(root.getAttribute(HIRES_REQ_ATTR) || '{}');
      payload = await renderHiResRegion(req);
    } catch (e) {
      payload = { ok: false, error: (e && e.message) || 'render failed' };
    }
    try {
      root.setAttribute(HIRES_OUT_ATTR, JSON.stringify(payload));
    } catch (e) {
      root.setAttribute(HIRES_OUT_ATTR, JSON.stringify({ ok: false, error: 'attribute too large' }));
    }
    document.dispatchEvent(new Event(HIRES_EVENT_OUT));
  });

  // PDFViewerApplication 就绪时间不定：轮询到 hook 装上为止（最多 ~10s）
  (function waitForViewer(tries) {
    if (hookWatermarkFilter()) return;
    if (tries <= 0) return;
    setTimeout(function () { waitForViewer(tries - 1); }, 200);
  })(50);

  const STORAGE_KEY = '__pdfExtensionFileUrl';

  function saveFileUrl(url) {
    if (!url) return;
    try {
      sessionStorage.setItem(STORAGE_KEY, url);
    } catch (e) {
      console.warn('[PDF viewer] 无法保存 PDF URL 到 sessionStorage', e);
    }
  }

  function loadFileUrl() {
    try {
      return sessionStorage.getItem(STORAGE_KEY);
    } catch (e) {
      return null;
    }
  }

  // 1. 在 viewer.mjs 读取 location.search 前截获并清理 file 参数
  // 优先从 ?file= 读取，刷新后地址栏已被清理，则从 sessionStorage 恢复
  const params = new URLSearchParams(window.location.search);
  let fileUrl = params.get('file');
  if (!fileUrl) {
    fileUrl = loadFileUrl();
  }
  if (fileUrl) {
    window.__pdfExtensionFileUrl = fileUrl;
    saveFileUrl(fileUrl);
    params.delete('file');
    const search = params.toString();
    const newUrl = window.location.pathname + (search ? '?' + search : '') + window.location.hash;
    try {
      window.history.replaceState(null, '', newUrl);
    } catch (e) {
      console.warn('[PDF viewer] 无法清理 file 查询参数', e);
    }
  }

  document.addEventListener('webviewerloaded', function () {
    var opts = window.PDFViewerApplicationOptions;
    if (opts) {
      opts.setAll({
        workerSrc: chrome.runtime.getURL('vendor/pdfjs/build/pdf.worker.polyfill.mjs'),
        sandboxBundleSrc: chrome.runtime.getURL('vendor/pdfjs/build/pdf.sandbox.polyfill.mjs'),
        wasmUrl: chrome.runtime.getURL('vendor/pdfjs/web/wasm/'),
        // CMap 和标准字体数据路径（相对于 worker 脚本的 URL）
        cMapUrl: chrome.runtime.getURL('vendor/pdfjs/web/cmaps/'),
        standardFontDataUrl: chrome.runtime.getURL('vendor/pdfjs/web/standard_fonts/'),
        disablePreferences: true,
        defaultUrl: '',
      });
    }
    var savedFileUrl = window.__pdfExtensionFileUrl;
    if (!savedFileUrl) return;

    // 监听 PDF.js 内部打开新文档，同步更新 sessionStorage
    document.addEventListener('documentloaded', function () {
      var currentUrl = PDFViewerApplication.url || PDFViewerApplication._src;
      if (currentUrl && currentUrl !== window.location.href) {
        saveFileUrl(currentUrl);
      }
    });

    // 2. 等 PDFViewerApplication 初始化完成后再加载文档
    PDFViewerApplication.initializedPromise.then(async function () {
      if (savedFileUrl.startsWith('file:')) {
        // 本地 PDF 直接交给 PDF.js 打开，使用 range 请求分块加载，避免大文件 OOM
        openLocalPdf(savedFileUrl);
        return;
      }

      // 网络 PDF：优先尝试 range 分块加载（让 PDF.js 自己控制分块，避免一次性 OOM）；
      // 仅在跨源/CORS 阻断 range 请求时回退到一次性 fetch
      try {
        await PDFViewerApplication.open({
          url: savedFileUrl,
          originalUrl: savedFileUrl,
        });
        saveFileUrl(savedFileUrl);
      } catch (err) {
        var msg = (err && err.message) ? err.message : String(err);
        // 跨源或 range 请求失败时，回退到一次性 fetch 整个文件
        // 注意：对于 100MB+ 的 PDF，这可能触发 OOM，但比直接失败好
        console.warn('[PDF viewer] Range loading failed, fallback to full fetch:', msg);
        try {
          var response = await fetch(savedFileUrl);
          if (!response.ok) {
            throw new Error('HTTP ' + response.status + ' ' + response.statusText);
          }
          var buffer = await response.arrayBuffer();
          await PDFViewerApplication.open({
            data: new Uint8Array(buffer),
            originalUrl: savedFileUrl,
          });
          saveFileUrl(savedFileUrl);
        } catch (fetchErr) {
          reportError('加载 PDF 失败：' + (fetchErr && fetchErr.message ? fetchErr.message : fetchErr));
        }
      }
    });

    function openLocalPdf(fileUrl) {
      function doOpen() {
        PDFViewerApplication.open({
          url: fileUrl,
          originalUrl: fileUrl,
        }).then(function () {
          saveFileUrl(fileUrl);
        }).catch(function (err) {
          var msg = err && err.message ? err.message : err;
          if (typeof msg === 'string' && (msg.indexOf('file origin') !== -1 || msg.indexOf('NotAllowedError') !== -1)) {
            showFilePermissionError();
          } else {
            reportError('加载本地 PDF 失败：' + msg);
          }
        });
      }

      // file:// 需要在 chrome://extensions 里开启"允许访问文件网址"
      // chrome.extension.isAllowedFileSchemeAccess 在 MV3 已弃用（chrome.extension 整体弃用），
      // 改为：直接尝试 doOpen，若失败且错误为 file origin/NotAllowed，则提示用户开启权限。
      // 对大多数用户（已开启权限）来说少一次 IPC 往返，更直接
      if (typeof chrome !== 'undefined' && chrome.extension && typeof chrome.extension.isAllowedFileSchemeAccess === 'function') {
        // 仍可用的旧版 Chrome：保留原有检查路径
        chrome.extension.isAllowedFileSchemeAccess(function (allowed) {
          if (!allowed) {
            showFilePermissionError();
            return;
          }
          doOpen();
        });
        return;
      }

      // 新版 Chrome：直接尝试打开，失败时按错误类型给提示
      doOpen();
    }

    function showFilePermissionError() {
      reportError(
        '无法加载本地 PDF：请在 chrome://extensions 中为本扩展开启“允许访问文件网址”权限，然后刷新页面。'
      );
    }

    function reportError(message) {
      console.error('[PDF viewer]', message);
      if (PDFViewerApplication && PDFViewerApplication._documentError) {
        PDFViewerApplication._documentError('pdfjs-loading-error', { message: message });
      }
    }

  }, { once: true });

  // 通知 background 更新右键菜单标题
  try {
    chrome.runtime.sendMessage({
      action: 'update-watermark-menu',
      watermarkActive: window.__pdfRemoveWatermark === true
    });
  } catch (e) {}

  // 监听来自 background.js 的去水印切换消息
  chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
    if (request.action === 'toggle-watermark') {
      // 统一消息协议：扩展页广播核对（_targetTabId）/ 直投由共享模块处理
      return MessageUtils.handleTabMessage(request, sender, sendResponse, function (sendResponse) {
        toggleWatermark();
        sendResponse({ success: true });
      });
    }
    return false;
  });

  function toggleWatermark() {
    if (window.__pdfRemoveWatermark) {
      window.__pdfRemoveWatermark = false;
      try { sessionStorage.removeItem('__pdfRemoveWatermark'); } catch (e) {}
    } else {
      window.__pdfRemoveWatermark = true;
      try { sessionStorage.setItem('__pdfRemoveWatermark', 'true'); } catch (e) {}
    }
    location.reload();
  }
})();
