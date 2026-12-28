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
  // ==================== 水印处理（识别 + 遮罩，不碰 pdf.js 的 canvas） ====================
  //
  // 历史教训（都是实测踩出来的，别再回到"改写页面 canvas"的路子）：
  //   1. 整页刷浅色像素会误伤：规格书页眉暗像素 9904 → 6161、彩色像素 10830 → 3078。
  //   2. 在 pagerendered 之后改写可见 canvas 有竞态：水印与页眉都排在内容流末尾绘制，
  //      慢机器上随后重绘会让水印"复活"，快机器上则把页眉抹掉。
  //   3. 用 pdf.js 的 operationsFilter 删水印算子也不稳：这份文件（CRPS 规格书）的
  //      页眉块（op 382���439：logo 图片 + 三行文字）在开关打开后整块不再绘制，
  //      而同一时刻算子列表、OCG 可见性、执行下标全部核对一致（实测 maxIdx=2115，
  //      2116 个算子全执行）。这条路依赖 pdf.js 的内部绘制语义，不可控，已放弃。
  //
  // 现在的做法：**页面 canvas 一个像素都不动**，而是在其上方叠一层"我们自己的"canvas：
  //   - 把页面像素 drawImage 到遮罩层；
  //   - 只在识别出的水印文字区域内，把"浅色 + 中性色"像素刷白；
  //   - 遮罩层 pointer-events:none，排在 textLayer 之前（不影响选中高亮）。
  // 底层只可能是"深色正文 / 彩色图"，原理上不可能被抹掉；判断错最多多盖一点浅色。
  // 识别依据是 PDF 结构（斜角 + 大字号 + 跨页重复的文字 / 名字像水印的图层），
  // 不再依赖任何亮度阈值。
  const WM = window.WatermarkKit;

  const wmState = {
    enabled: false,
    strings: new Set(),     // 学到的水印字符串
    bodyMedian: 0,          // 正文中位字号（pt）
    docHasWatermark: false,
    layers: [],             // 名字像水印的图层（只作为"这份文档有水印"的证据）
    pagesScanned: 0,
    textItemsDropped: 0,
    // 按页号去重：同一页多次 pagerendered / textlayerrendered 只算 1 页，
    // 像素按页记录并在重新应用遮罩时替换该页旧值（不重复累加）
    maskStats: WM && typeof WM.createMaskStats === 'function'
      ? WM.createMaskStats()
      : { record: function () {}, pageCount: function () { return 0; }, totalPixels: function () { return 0; } },
    errors: []
  };
  const wmPageProto = { value: null };

  /** 调试开关（sessionStorage.__wmDebug，逗号分隔） */
  function wmDebug() {
    try { return sessionStorage.getItem('__wmDebug') || ''; } catch (e) { return ''; }
  }

  function wmEnabled() {
    return !!window.__pdfRemoveWatermark && !!WM;
  }

  // ==================== 遮罩层 ====================

  /**
   * 给某一页准备遮罩层（复用同一个 canvas 节点）。
   * @param {HTMLElement} pageEl
   * @param {HTMLCanvasElement} pageCanvas
   * @returns {HTMLCanvasElement}
   */
  function wmEnsureOverlay(pageEl, pageCanvas) {
    let overlay = pageEl.querySelector('canvas.ai-wm-overlay');
    if (!overlay) {
      overlay = document.createElement('canvas');
      overlay.className = 'ai-wm-overlay';
      // 挂在 canvasWrapper 里：textLayer 是它的兄弟且排在其后，选中高亮不会被挡住
      const wrapper = pageCanvas.parentElement || pageEl;
      overlay.style.setProperty('position', 'absolute', 'important');
      overlay.style.setProperty('left', '0', 'important');
      overlay.style.setProperty('top', '0', 'important');
      overlay.style.setProperty('width', '100%', 'important');
      overlay.style.setProperty('height', '100%', 'important');
      overlay.style.setProperty('pointer-events', 'none', 'important');
      overlay.style.setProperty('z-index', '1', 'important');
      wrapper.appendChild(overlay);
    }
    if (overlay.width !== pageCanvas.width || overlay.height !== pageCanvas.height) {
      overlay.width = pageCanvas.width;
      overlay.height = pageCanvas.height;
    }
    return overlay;
  }

  /**
   * 收集该页水印文字的区域（页面 CSS 坐标，相对页面左上角）。
   * 页面遮罩层与高清 OCR 临时 canvas 共用这份区域，再按各自倍率/选区偏移换算。
   * @param {HTMLElement} pageEl
   * @returns {Array<{x0:number,y0:number,x1:number,y1:number}>}
   */
  function wmWatermarkRegionsCss(pageEl) {
    const textLayer = pageEl.querySelector('.textLayer');
    if (!textLayer) return [];
    const keys = [...wmState.strings].filter(Boolean);
    if (!keys.length) return [];
    const pageRect = pageEl.getBoundingClientRect();
    if (!pageRect.width || !pageRect.height) return [];
    const regions = [];
    textLayer.querySelectorAll('span').forEach(function (sp) {
      const text = WM.normalizeString(sp.textContent);
      if (!text) return;
      const hit = keys.some(function (k) { return text === k || text.indexOf(k) !== -1; });
      if (!hit) return;
      const r = sp.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const x0 = Math.max(0, r.left - pageRect.left);
      const y0 = Math.max(0, r.top - pageRect.top);
      const x1 = Math.min(pageRect.width, r.right - pageRect.left);
      const y1 = Math.min(pageRect.height, r.bottom - pageRect.top);
      if (x1 <= x0 || y1 <= y0) return;
      regions.push({ x0: x0, y0: y0, x1: x1, y1: y1 });
    });
    return regions;
  }

  /**
   * 收集该页水印文字的区域（换算到页面 canvas 的像素坐标）。
   * @param {HTMLElement} pageEl
   * @param {HTMLCanvasElement} pageCanvas
   * @returns {Array<{x0:number,y0:number,x1:number,y1:number}>}
   */
  function wmWatermarkRegions(pageEl, pageCanvas) {
    const pageRect = pageEl.getBoundingClientRect();
    if (!pageRect.width || !pageRect.height) return [];
    return WM.mapRegionsToCanvas(wmWatermarkRegionsCss(pageEl), {
      selectionLeft: 0,
      selectionTop: 0,
      scaleX: pageCanvas.width / pageRect.width,
      scaleY: pageCanvas.height / pageRect.height,
      canvasWidth: pageCanvas.width,
      canvasHeight: pageCanvas.height
    });
  }

  /**
   * 在遮罩层上把水印区域内的"浅色 + 中性色"像素刷白。页面 canvas 不受影响。
   *
   * 阈值取 110：实测两类水印分别是 alpha 0.2 的黑字（渲染成 luma 204）与实心浅灰
   * #85878b（luma 135）；正文/线条是 0–60，抗锯齿过渡带在 60–110，取 110 两边都安全。
   *
   * @param {number} pageNumber
   * @returns {number} 被刷白的像素数
   */
  function wmApplyOverlay(pageNumber) {
    if (!wmEnabled() || !wmState.docHasWatermark) return 0;
    const pageEl = document.querySelector('.page[data-page-number="' + pageNumber + '"]');
    if (!pageEl) return 0;
    const pageCanvas = pageEl.querySelector('canvas:not(.ai-wm-overlay)');
    if (!pageCanvas || !pageCanvas.width || !pageCanvas.height) return 0;
    const regions = wmWatermarkRegions(pageEl, pageCanvas);
    const overlay = wmEnsureOverlay(pageEl, pageCanvas);
    const ctx = overlay.getContext('2d', { willReadFrequently: true });
    if (!ctx) return 0;
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    if (!regions.length) return 0;
    try {
      ctx.drawImage(pageCanvas, 0, 0);
      const img = ctx.getImageData(0, 0, overlay.width, overlay.height);
      const changed = WM.whitenRegions(img.data, overlay.width, overlay.height, regions);
      if (!changed) {
        ctx.clearRect(0, 0, overlay.width, overlay.height);
        return 0;
      }
      ctx.putImageData(img, 0, 0);
      wmState.maskStats.record(pageNumber, changed);
      return changed;
    } catch (e) {
      wmState.errors.push('overlay:' + pageNumber + ' ' + ((e && e.message) || e));
      return 0;
    }
  }

  // ==================== 文本层剔除（幽灵选区方块 / 复制带水印字） ====================

  /**
   * 文本层剔除：命中水印特征的文字不再生成 span。
   */
  function wmInstallTextFilter() {
    const proto = wmPageProto.value;
    if (!proto || proto.__wmTextPatched) return;
    const origGetText = proto.__wmOrigGetText || proto.getTextContent;
    proto.getTextContent = function (opts) {
      const promise = origGetText.call(this, opts);
      if (!wmEnabled()) return promise;
      return promise.then(function (content) {
        if (!content || !Array.isArray(content.items)) return content;
        let dropped = 0;
        const items = content.items.filter(function (it) {
          if (!it || !it.str) return true;
          const key = WM.normalizeString(it.str);
          const learned = key && wmState.strings.has(key);
          const geometric = WM.isWatermarkTextItem(it, wmState.bodyMedian);
          if (!learned && !(wmState.docHasWatermark && geometric)) return true;
          dropped++;
          return false;
        });
        wmState.textItemsDropped += dropped;
        return Object.assign({}, content, { items: items });
      });
    };
    proto.__wmTextPatched = true;
  }

  /**
   * 已经渲染好的文本层补刀：把命中水印字符串的 span 隐藏。
   * 必要性：pdf.js 在页面首次绘制时就把 textLayer 建好了，之后再改 getTextContent 不会重建。
   * @param {number} pageNumber
   */
  function wmScrubTextLayer(pageNumber) {
    if (!wmEnabled() || !wmState.docHasWatermark) return;
    const pageEl = document.querySelector('.page[data-page-number="' + pageNumber + '"]');
    if (!pageEl) return;
    const keys = [...wmState.strings].filter(Boolean);
    if (!keys.length) return;
    let hidden = 0;
    pageEl.querySelectorAll('.textLayer span').forEach(function (sp) {
      const key = WM.normalizeString(sp.textContent);
      if (!key) return;
      const hit = keys.some(function (k) { return key === k || key.indexOf(k) !== -1; });
      if (!hit) return;
      // 用 visibility 而不是 display：保留几何信息，遮罩层还要用它算水印区域
      if (sp.style.visibility !== 'hidden') {
        sp.style.visibility = 'hidden';
        hidden++;
      }
    });
    if (hidden) wmState.textItemsDropped += hidden;
  }

  // ==================== 文档级识别 ====================

  /**
   * 读 optionalContent 配置里"名字像水印"的图层（只作为证据，绝不改可见性 ——
   * 实测这份文档的页眉就在那个图层里，关掉图层会连红色商标一起消失）。
   * @param {Object} app
   * @returns {Promise<Array<{id: string, name: string}>>}
   */
  async function wmReadLayers(app) {
    try {
      const cfg = await app.pdfViewer.optionalContentConfigPromise;
      return cfg ? WM.findWatermarkLayers(cfg) : [];
    } catch (e) {
      wmState.errors.push('ocg: ' + ((e && e.message) || e));
      return [];
    }
  }

  /**
   * 扫描样张页，学习水印字符串与正文中位字号。
   * @param {Object} app
   */
  async function wmLearnFromDocument(app) {
    const doc = app.pdfDocument;
    if (!doc) return;
    const total = doc.numPages || 1;
    const picks = [];
    const sampleCount = Math.min(4, total);
    for (let i = 0; i < sampleCount; i++) {
      picks.push(1 + Math.floor((total - 1) * (i / Math.max(1, sampleCount))));
    }
    const pages = [];
    for (const n of picks) {
      try {
        const page = await doc.getPage(n);
        const proto = wmPageProto.value || Object.getPrototypeOf(page);
        const content = await (proto.__wmOrigGetText || proto.getTextContent).call(page, { disableCombineTextItems: false });
        pages.push({ items: content.items || [] });
      } catch (e) {
        wmState.errors.push('learn:' + n + ' ' + ((e && e.message) || e));
      }
    }
    wmState.pagesScanned = pages.length;
    if (!pages.length) return;
    const learned = WM.learnWatermarkStrings(pages);
    wmState.strings = learned.strings;
    wmState.bodyMedian = WM.bodyMedianSize(pages[0].items);
    wmState.docHasWatermark = learned.strings.size > 0 || wmState.layers.length > 0;
    if (wmState.docHasWatermark) wmInstallTextFilter();
  }

  // ==================== 流水线装配 ====================

  /**
   * 装上水印流水线（PDFViewerApplication 就绪后调用）。
   * @returns {boolean} 是否已就绪
   */
  function installWatermarkPipeline() {
    const app = window.PDFViewerApplication;
    if (!app || !app.eventBus || !WM) return false;
    if (app.__wmPipeline) return true;
    app.__wmPipeline = true;
    wmState.enabled = wmEnabled();

    /** 拿 PDFPageProxy 原型（pdf.js 没有导出该类，只能从实例取） */
    async function primePrototype() {
      if (wmPageProto.value || !app.pdfDocument) return;
      try {
        const page = await app.pdfDocument.getPage(1);
        const proto = Object.getPrototypeOf(page);
        if (!proto.__wmOrigGetText) {
          Object.defineProperty(proto, '__wmOrigGetText', { value: proto.getTextContent, configurable: true });
        }
        wmPageProto.value = proto;
        wmInstallTextFilter();
      } catch (e) {
        wmState.errors.push('proto: ' + ((e && e.message) || e));
      }
    }

    let processedDoc = null;
    async function processDocumentLoaded() {
      if (!app.pdfDocument || app.pdfDocument === processedDoc) return;
      processedDoc = app.pdfDocument;
      if (wmDebug().indexOf('nohandler') !== -1) return;
      wmState.enabled = wmEnabled();
      if (!wmEnabled()) return;
      await primePrototype();
      wmState.layers = await wmReadLayers(app);
      await wmLearnFromDocument(app);
      if (!wmState.docHasWatermark) return;
      // 已经渲染过的页补一次：文本层补刀 + 遮罩
      document.querySelectorAll('.page[data-page-number]').forEach(function (el) {
        const n = Number(el.dataset.pageNumber);
        wmScrubTextLayer(n);
        wmApplyOverlay(n);
      });
      wmReport();
    }

    app.eventBus.on('documentloaded', processDocumentLoaded);
    // 本地小 PDF 可能在我们轮询装上流水线之前就跑完了 documentloaded 事件：
    // 此时 pdfDocument 已存在，立即补跑一次（按文档对象去重，事件晚到也不会重复处理）。
    if (app.pdfDocument) Promise.resolve().then(processDocumentLoaded);

    app.eventBus.on('pagerendered', function (evt) {
      if (!wmEnabled()) return;
      wmScrubTextLayer(evt.pageNumber);
      wmApplyOverlay(evt.pageNumber);
    });

    app.eventBus.on('textlayerrendered', function (evt) {
      if (!wmEnabled()) return;
      wmScrubTextLayer(evt.pageNumber);
      wmApplyOverlay(evt.pageNumber);
    });

    window.__watermarkStats = function () {
      return {
        enabled: wmEnabled(),
        docHasWatermark: wmState.docHasWatermark,
        watermarkStrings: [...wmState.strings],
        layers: wmState.layers,
        pagesScanned: wmState.pagesScanned,
        textItemsDropped: wmState.textItemsDropped,
        maskedPages: wmState.maskStats.pageCount(),
        maskedPixels: wmState.maskStats.totalPixels(),
        errors: wmState.errors
      };
    };
    return true;
  }

  /** 处理结果反馈：让用户/排查者一眼看出“到底生效没有” */
  function wmReport() {
    if (!wmState.docHasWatermark) return;
    let msg;
    if (wmState.strings.size) {
      msg = '已隐藏水印：' + wmState.strings.size + ' 组文字（' + wmState.maskStats.pageCount() + ' 页）';
    } else if (wmState.layers.length) {
      msg = '已隐藏水印图层：' + wmState.layers.map(function (g) { return g.name; }).join('、');
    } else {
      return;
    }
    try {
      if (window.Toast && typeof window.Toast.show === 'function') window.Toast.show(msg, 'info');
    } catch (e) {}
    console.info('[PDF viewer] watermark:', msg, window.__watermarkStats());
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
    const pageEl = document.querySelector('.page[data-page-number="' + pageNumber + '"]');
    // PDF.js 页面按 CSS 单位显示（96/72）：currentScale 是 PDF 用户单位倍率，
    // 选区 rect 却是页面 CSS 像素。先把 PDF 单位换算成 CSS 单位再乘 factor，
    // 否则 viewport 与画布尺寸差 4/3 倍，内容缩在左上角、水印区域映射整体错位。
    const baseViewport = page.getViewport({ scale: baseScale });
    const pageContentWidth = pageEl
      ? (pageEl.clientWidth || Math.max(0, pageEl.getBoundingClientRect().width - (pageEl.clientLeft || 0) * 2))
      : 0;
    const cssUnitsPerPdf = pageContentWidth > 0 && baseViewport.width > 0
      ? pageContentWidth / baseViewport.width
      : (96 / 72);
    const viewport = page.getViewport({ scale: baseScale * cssUnitsPerPdf * factor });
    // 绝对子元素相对 .page 的 padding box（边框内）定位，选区坐标是相对边框盒的 CSS 像素；
    // 平移量要减去边框宽度，否则高分辨率截图会带上边框偏移、水印区域映射错位。
    const borderLeft = pageEl ? (pageEl.clientLeft || 0) : 0;
    const borderTop = pageEl ? (pageEl.clientTop || 0) : 0;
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
      transform: [1, 0, 0, 1,
        -((rect.left || 0) - borderLeft) * factor,
        -((rect.top || 0) - borderTop) * factor],
      background: 'rgb(255,255,255)'
    }).promise;

    // 水印：这张图是我们自己的临时 canvas（不影响页面渲染），但洗白必须像页面遮罩一样
    // 只在水印文字区域内进行——整幅选区刷“浅色 + 中性色”会洗掉浅灰正文/表格线。
    // 复用文本层水印区域（页面 CSS 坐标），按「选区相对页面偏移 × 重渲染倍率」换算到本 canvas。
    if (wmEnabled() && wmState.docHasWatermark) {
      try {
        const cssRegions = pageEl ? wmWatermarkRegionsCss(pageEl) : [];
        const regions = WM.mapRegionsToCanvas(cssRegions, {
          selectionLeft: rect.left || 0,
          selectionTop: rect.top || 0,
          scaleX: factor,
          scaleY: factor,
          canvasWidth: width,
          canvasHeight: height
        });
        if (regions.length) {
          const img = ctx.getImageData(0, 0, width, height);
          const changed = WM.whitenRegions(img.data, width, height, regions);
          if (changed) ctx.putImageData(img, 0, 0);
        }
      } catch (e) {
        wmState.errors.push('hires:' + ((e && e.message) || e));
      }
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

  // PDFViewerApplication 就绪时间不定：轮询到流水线装上为止（最多 ~10s）
  (function waitForViewer(tries) {
    if (installWatermarkPipeline()) return;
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
        // pdf.js 6.5 起把渲染拆出独立 renderer 模块（默认 worker 渲染关闭时不加载），
        // 显式给绝对路径，避免它按「相对本文档」去 ../build/ 解析（扩展根目录没有上一级）
        rendererSrc: chrome.runtime.getURL('vendor/pdfjs/build/pdf.renderer.mjs'),
        wasmUrl: chrome.runtime.getURL('vendor/pdfjs/web/wasm/'),
        // CMap 和标准字体数据路径（相对于 worker 脚本的 URL）
        cMapUrl: chrome.runtime.getURL('vendor/pdfjs/web/cmaps/'),
        standardFontDataUrl: chrome.runtime.getURL('vendor/pdfjs/web/standard_fonts/'),
        // PDF.js 6.4+ 内置 ICC 配色（qcms）会去拉 iccs/ 下的配置文件，
        // 不显式给绝对路径会去扩展根目录的上一级找 → 控制台 404 且颜色转换失效
        iccUrl: chrome.runtime.getURL('vendor/pdfjs/web/iccs/'),
        // 界面语言：PDF.js 6.5 的 l10n 语言只认 localeProperties.lang（不是 locale！），
        // 默认值是 navigator.language。这里强制中文，避免英文环境拿到不存在的 en-US
        // 语言包（我们只 vendored zh-CN / zh-TW）导致所有按钮 label/title 变成空串。
        localeProperties: { lang: 'zh-CN' },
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

  // 通知 background 更新右键菜单标题（安全发送：Promise 拒绝/回调 lastError 都不留未处理异常）
  MessageUtils.sendSafely({
    action: 'update-watermark-menu',
    watermarkActive: window.__pdfRemoveWatermark === true
  });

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
