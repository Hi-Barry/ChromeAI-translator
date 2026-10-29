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

  // ==================== 水印处理（结构化：图层 → 算子 → 像素兜底） ====================
  //
  // 历史教训（都是实测踩出来的，别再回退到"整页刷浅色像素"）：
  //   1. 像素阈值天然分不开水印与正文：规格书水印是"黑字 20% alpha"（渲染成 luma 204）
  //      或"实心浅灰 #85878b"（luma 135）；而正文抗锯齿像素铺满 46..255 整条灰阶。
  //      刷白会连带抹掉页眉（实测暗像素 9904 → 6161、彩色像素 10830 → 3078）。
  //   2. 在 pagerendered 之后改写可见 canvas 存在竞态：水印/页眉都排在内容流末尾绘制，
  //      慢机器上随后重绘会让水印"复活"，快机器上则把页眉抹掉。
  //
  // 现在按社区公认的可靠顺序（PDFBox RemoveAllText / pdf-strip-watermark / PyMuPDF #2823）：
  //   L1 可选内容图层（OCG）：水印在图层里 → 直接 setVisibility(false)，一个像素都不碰。
  //   L2 文字特征 + operationsFilter：给 pdf.js 的渲染算子过滤器，跳过水印的 showText。
  //   L3 像素兜底（默认关闭，设置页可开）：只处理检测到的水印区域，且带安全校验。
  const WM = window.WatermarkKit;
  // 注意：pdf-viewer-init.js 是经典脚本，执行时 pdf.mjs/viewer.mjs（模块）还没跑，
  // 所以不能在这里捕获 pdfjsLib.OPS，必须用到时再取。
  function opsTable() {
    return (window.pdfjsLib && window.pdfjsLib.OPS) || null;
  }

  // 水印流水线状态（诊断用：window.__watermarkStats）
  const wmState = {
    enabled: false,
    aggressive: false,
    layers: [],            // 命中的水印图层 [{id, name}]
    strings: new Set(),    // 学到的水印字符串
    bodyMedian: 0,         // 正文中位字号（pt）
    docHasWatermark: false,
    mode: 'off',            // 'ops' = 算子过滤生效；'layers' = 图层兜底
    pagesScanned: 0,
    opMatches: 0,
    opPagesHit: 0,
    textItemsDropped: 0,
    pixelCleanups: 0,
    errors: []
  };
  const wmPageOpSets = new Map();       // pageNumber → Set<number>（渲染回调里只查表）
  const wmPageProto = { value: null };

  /** 调试开关（sessionStorage.__wmDebug，见 tests 与排查手册） */
  function wmDebug() {
    try { return sessionStorage.getItem('__wmDebug') || ''; } catch (e) { return ''; }
  }

  function wmEnabled() {
    return !!window.__pdfRemoveWatermark && !!WM;
  }

  /**
   * 给页面渲染注入算子过滤器：命中水印的 showText 直接不画。
   * 依赖 vendored pdf.mjs 的一行补丁（对齐上游 PR #21868）：过滤器能拿到算子列表本身，
   * 否则下标与 getOperatorList() 的结果对不上（pdf.js issue #20399）。
   */
  function wmInstallRenderFilter() {
    const proto = wmPageProto.value;
    if (!proto || proto.__wmRenderPatched) return;
    const origRender = proto.render;
    // 保留原实现：诊断/对比测试需要绕过包装器直接渲染
    try {
      Object.defineProperty(proto, '__wmOrigRender', { value: origRender, configurable: true });
    } catch (e) {}
    proto.render = function (params) {
      if (!wmEnabled()) return origRender.call(this, params);
      const pageNumber = this.pageNumber;
      const dropSet = wmState.docHasWatermark ? wmPageOpSets.get(pageNumber) : null;
      if (!dropSet || !dropSet.size) return origRender.call(this, params);
      const prev = params && params.operationsFilter;
      const patched = Object.assign({}, params, {
        // 只查表，不在这里做任何计算：过滤器在渲染循环里被逐个算子调用，
        // 任何重活（走查算子表）都会干扰 pdf.js 的分块绘制。
        // 同时绝不允许抛出：抛异常会让 pdf.js 静默取消渲染任务，页面只画一半。
        operationsFilter: function (index, operatorList) {
          try {
            if (typeof prev === 'function' && !prev(index, operatorList)) return false;
            return !dropSet.has(index);
          } catch (e) {
            wmState.errors.push('filter: ' + ((e && e.message) || e));
            return true;
          }
        }
      });
      return origRender.call(this, patched);
    };
    proto.__wmRenderPatched = true;
  }

  /**
   * 预先算好某一页要跳过的水印算子（异步、在渲染之外完成）。
   * @param {Object} app
   * @param {number} pageNumber
   * @returns {Promise<number>} 命中的算子数
   */
  async function wmPreparePage(app, pageNumber) {
    const OPS = opsTable();
    if (!OPS || !app.pdfDocument) return 0;
    if (wmPageOpSets.has(pageNumber)) return wmPageOpSets.get(pageNumber).size;
    let set = new Set();
    try {
      const page = await app.pdfDocument.getPage(pageNumber);
      const ops = await page.getOperatorList();
      const res = WM.opWatermarkIndices(ops.fnArray, ops.argsArray, OPS, { minMatchesPerPage: 2 });
      if (res.indices.length) {
        set = new Set(res.indices);
        wmState.opMatches += res.indices.length;
        wmState.opPagesHit += 1;
        if (wmDebug().indexOf('trace') !== -1) {
          wmState.trace = wmState.trace || [];
          wmState.trace.push({ page: pageNumber, len: ops.fnArray.length, matches: res.indices.length, median: Math.round(res.medianSize), first: res.indices.slice(0, 6) });
        }
      }
    } catch (e) {
      wmState.errors.push('prepare:' + pageNumber + ' ' + ((e && e.message) || e));
    }
    wmPageOpSets.set(pageNumber, set);
    return set.size;
  }

  /**
   * 已经渲染好的文本层补刀：把命中水印字符串的 span 隐藏。
   * 必要性：pdf.js 在页面首次绘制时就建好了 textLayer，之后再改 getTextContent 不会重建；
   * 所以既要拦新请求（下面的 getTextContent 包装），也要清存量（本函数）。
   * @param {number} pageNumber
   */
  function wmScrubTextLayer(pageNumber) {
    if (!wmEnabled() || !wmState.docHasWatermark) return;
    const pageEl = document.querySelector('.page[data-page-number="' + pageNumber + '"]');
    if (!pageEl) return;
    const keys = [...wmState.strings].filter(Boolean);
    let hidden = 0;
    pageEl.querySelectorAll('.textLayer span').forEach(function (sp) {
      const key = WM.normalizeString(sp.textContent);
      if (!key) return;
      // 组合串（多个 item 合进一个 span）里含水印字也要清
      const hit = keys.some(function (s) { return key === s || key.indexOf(s) !== -1; });
      if (!hit) return;
      sp.style.display = 'none';
      hidden++;
    });
    if (hidden) wmState.textItemsDropped += hidden;
  }

  /**
   * 文本层剔除：命中水印特征的文字不再生成 span。
   * 这同时解决"选中后出现看不见的方块"和"复制文本带上水印字"。
   */
  function wmInstallTextFilter() {
    const proto = wmPageProto.value;
    if (!proto || proto.__wmTextPatched) return;
    const origGetText = proto.getTextContent;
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
   * L1：关闭命名像水印的可选内容图层（Word/Acrobat 导出的规格书常见，组名就叫 Watermark）。
   * @returns {Promise<Array<{id: string, name: string}>>}
   */
  async function wmApplyLayers(app) {
    let cfg;
    try {
      cfg = await app.pdfViewer.optionalContentConfigPromise;
    } catch (e) {
      wmState.errors.push('ocg: ' + ((e && e.message) || e));
      return [];
    }
    if (!cfg) return [];
    const found = WM.findWatermarkLayers(cfg);
    if (!found.length) return [];
    try {
      found.forEach(function (g) { cfg.setVisibility(g.id, false); });
      // 官方刷新通道：pdf.js 收到该事件会用新配置重解析算子列表并重绘
      app.eventBus.dispatch('optionalcontentconfig', { source: window, promise: Promise.resolve(cfg) });
      wmState.layers = found;
    } catch (e) {
      wmState.errors.push('ocg-apply: ' + ((e && e.message) || e));
      return [];
    }
    return found;
  }

  /**
   * 扫描样张页，学习水印字符串与正文中位字号（跨页重复度是区分"斜排标题"的关键）。
   */
  async function wmLearnFromDocument(app) {
    const doc = app.pdfDocument;
    if (!doc) return;
    const total = doc.numPages || 1;
    const picks = [];
    for (let i = 0; i < Math.min(4, total); i++) picks.push(1 + Math.floor((total - 1) * (i / Math.max(1, Math.min(4, total)))));
    const pages = [];
    for (const n of picks) {
      try {
        const page = await doc.getPage(n);
        const proto = wmPageProto.value || Object.getPrototypeOf(page);
        // 直接用未打补丁的原始实现取文本，避免被自己的过滤器影响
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
    wmState.docHasWatermark = learned.strings.size > 0;
    if (wmState.docHasWatermark) {
      wmInstallRenderFilter();
      wmInstallTextFilter();
    }
  }

  /**
   * 选路策略（不碰算子列表，避免与渲染任务抢同一个页面意图）：
   *   - 文本层里能找到“斜角 + 大字号 + 跨页重复”的文字水印 → 'ops'（算子级精确删除）
   *   - 只有命名像水印的图层（可能是矢量/图片水印）→ 'layers'（图层兜底）
   *   - 都没有 → 'off'
   *
   * 为什么不再在加载时调 getOperatorList 探测：实测它会和 viewer 自己的渲染抢
   * 同一个 page 的算子流（不同 annotationMode 对应不同 intentState），导致渲染拿到
   * 不完整的算子列表 —— 表现就是内容流末尾绘制的东西（页眉、商标）凭空消失。
   * 算子命中数改为在渲染过滤器里惰性计算（按 operatorList 对象缓存）。
   *
   * @param {Object} app
   * @returns {Promise<'ops'|'layers'|'off'>}
   */
  async function wmChooseMode(app) {
    if (wmState.strings.size > 0) return 'ops';
    if (wmDebug().indexOf('nolayers') !== -1) return 'off';
    const layers = await wmApplyLayers(app);
    return layers.length ? 'layers' : 'off';
  }

  /**
   * L3：像素兜底（默认关闭）。只处理检测到的水印文字所在区域，并在写回前做安全校验：
   * 暗像素/彩色像素减少超过 0.2% 就放弃（防止重演"页眉被抹"）。
   * @param {number} pageNumber
   */
  function wmPixelFallback(pageNumber) {
    if (!wmState.aggressive || !wmEnabled()) return;
    const pageEl = document.querySelector('.page[data-page-number="' + pageNumber + '"]');
    const canvas = pageEl && pageEl.querySelector('canvas');
    if (!canvas || !canvas.width) return;
    const textLayer = pageEl.querySelector('.textLayer');
    if (!textLayer) return;
    const rects = [...textLayer.querySelectorAll('span')]
      .filter(function (sp) { return wmState.strings.has(WM.normalizeString(sp.textContent)); })
      .map(function (sp) { return sp.getBoundingClientRect(); });
    if (!rects.length) return;
    const pageRect = pageEl.getBoundingClientRect();
    const kx = canvas.width / pageRect.width;
    const ky = canvas.height / pageRect.height;
    let ctx;
    try {
      ctx = canvas.getContext('2d', { willReadFrequently: true });
      const snap = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const before = WM.countContentPixels(snap.data);
      const d = snap.data;
      let touched = 0;
      rects.forEach(function (r) {
        const x0 = Math.max(0, Math.round((r.left - pageRect.left) * kx));
        const y0 = Math.max(0, Math.round((r.top - pageRect.top) * ky));
        const x1 = Math.min(canvas.width, Math.round((r.right - pageRect.left) * kx));
        const y1 = Math.min(canvas.height, Math.round((r.bottom - pageRect.top) * ky));
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const i = (y * canvas.width + x) * 4;
            const mx = Math.max(d[i], d[i + 1], d[i + 2]);
            const mn = Math.min(d[i], d[i + 1], d[i + 2]);
            if (mx < 110) continue;              // 深色正文：不动
            if (mx - mn > 26) continue;          // 彩色：不动
            d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
            touched++;
          }
        }
      });
      if (!touched) return;
      const after = WM.countContentPixels(d);
      if (!WM.isPixelDeltaSafe(before, after)) {
        wmState.errors.push('pixel-unsafe:page' + pageNumber);
        return;
      }
      ctx.putImageData(snap, 0, 0);
      wmState.pixelCleanups++;
    } catch (e) {
      wmState.errors.push('pixel: ' + ((e && e.message) || e));
    }
  }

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

    // 拿 PDFPageProxy 原型（pdf.js 没有把该类导出，只能从实例取）
    async function primePrototype() {
      if (wmPageProto.value || !app.pdfDocument) return;
      try {
        const page = await app.pdfDocument.getPage(1);
        const proto = Object.getPrototypeOf(page);
        if (!proto.__wmOrigGetText) {
          Object.defineProperty(proto, '__wmOrigGetText', { value: proto.getTextContent, configurable: true });
        }
        wmPageProto.value = proto;
        wmInstallRenderFilter();
        wmInstallTextFilter();
      } catch (e) {
        wmState.errors.push('proto: ' + ((e && e.message) || e));
      }
    }

    app.eventBus.on('documentloaded', async function () {
      if (wmDebug().indexOf('nohandler') !== -1) return;
      wmState.enabled = wmEnabled();
      try {
        wmState.aggressive = await readAggressiveFlag();
      } catch (e) {
        wmState.aggressive = false;
      }
      if (!wmEnabled()) return;
      const dbg = wmDebug();
      if (dbg.indexOf('noprime') === -1) await primePrototype();
      // 等首屏渲染落定：后续任何动作（刷新/改图层）都不该打断进行中的渲染任务
      if (dbg.indexOf('nowait') === -1) await wmWaitFirstRender(app);
      if (dbg.indexOf('nolearn') === -1) await wmLearnFromDocument(app);
      wmState.mode = await wmChooseMode(app);
      if (wmState.mode === 'off') return;
      if (wmState.mode === 'ops') {
        // 先把这个文档的可见页算子下标算好（异步、在渲染之外完成），再触发重绘。
        // 顺序很重要：过滤器在渲染循环里只查表，不能让它在绘制过程中做重活。
        const visible = [];
        for (let n = 1; n <= Math.min(3, app.pagesCount || 1); n++) visible.push(n);
        for (const n of visible) await wmPreparePage(app, n);
        if (dbg.indexOf('norefresh') === -1 && wmState.opMatches > 0) {
          // 只 refresh 一次不够：此时 pdf.js 的算子流还在分块推送（实测首屏列表只有
          // 996/2116 条），过早刷新会让渲染任务停在半截——内容流末尾绘制的页眉/商标
          // 就永久缺失（水印同样在末尾，但反正要被过滤掉，所以只暴露成"页眉丢了"）。
          // 等算子流推完再刷一次即可，实测修复。
          await wmRefreshAndWait(app);
          await wmRefreshAndWait(app);
        }
      }
      // 学习完成后再把已存在的文本层扫一遍（首屏的 textLayer 早于学习就建好了）
      document.querySelectorAll('.page[data-page-number]').forEach(function (el) {
        wmScrubTextLayer(Number(el.dataset.pageNumber));
      });
      wmReport();
    });

    app.eventBus.on('pagerendered', function (evt) {
      if (!wmEnabled()) return;
      wmScrubTextLayer(evt.pageNumber);
      if (wmState.aggressive) wmPixelFallback(evt.pageNumber);
    });

    app.eventBus.on('textlayerrendered', function (evt) {
      if (!wmEnabled()) return;
      wmScrubTextLayer(evt.pageNumber);
    });

    window.__watermarkStats = function () {
      return {
        enabled: wmEnabled(),
        aggressive: wmState.aggressive,
        mode: wmState.mode,
        opPagesHit: wmState.opPagesHit,
        layers: wmState.layers,
        watermarkStrings: [...wmState.strings],
        docHasWatermark: wmState.docHasWatermark,
        pagesScanned: wmState.pagesScanned,
        opMatches: wmState.opMatches,
        textItemsDropped: wmState.textItemsDropped,
        pixelCleanups: wmState.pixelCleanups,
        trace: wmState.trace || [],
        errors: wmState.errors
      };
    };
    return true;
  }

  /**
   * 触发一次重绘并等待渲染落定（或超时）。
   * @param {Object} app
   * @param {number} [timeoutMs=5000]
   * @returns {Promise<void>}
   */
  function wmRefreshAndWait(app, timeoutMs) {
    const limit = timeoutMs || 5000;
    return new Promise(function (resolve) {
      let done = false;
      function finish() {
        if (done) return;
        done = true;
        try { app.eventBus.off('pagerendered', finish); } catch (e) {}
        resolve();
      }
      try {
        app.eventBus.on('pagerendered', finish);
        app.pdfViewer.refresh();
      } catch (e) {
        finish();
        return;
      }
      setTimeout(finish, limit);
    });
  }

  /**
   * 等首屏渲染完成（或超时）。用于把"改图层"这个动作挪到渲染落定之后。
   * @param {Object} app PDFViewerApplication
   * @param {number} [timeoutMs=4000]
   * @returns {Promise<void>}
   */
  function wmWaitFirstRender(app, timeoutMs) {
    const limit = timeoutMs || 4000;
    return new Promise(function (resolve) {
      let done = false;
      function finish() {
        if (done) return;
        done = true;
        try { app.eventBus.off('pagerendered', finish); } catch (e) {}
        resolve();
      }
      try {
        app.eventBus.on('pagerendered', finish);
      } catch (e) {}
      setTimeout(finish, limit);
    });
  }

  /**
   * 读"激进模式"配置（像素兜底，默认关闭）。
   * @returns {Promise<boolean>}
   */
  function readAggressiveFlag() {
    return new Promise(function (resolve) {
      try {
        if (!chrome || !chrome.storage || !chrome.storage.sync) { resolve(false); return; }
        chrome.storage.sync.get({ watermarkAggressive: false }, function (items) {
          resolve(!!(items && items.watermarkAggressive));
        });
      } catch (e) {
        resolve(false);
      }
    });
  }

  /** 处理结果反馈：让用户/排查者一眼看出"到底生效没有" */
  function wmReport() {
    if (!wmState.docHasWatermark) return;
    let msg;
    if (wmState.mode === 'layers' && wmState.layers.length) {
      msg = '已隐藏水印图层：' + wmState.layers.map(function (g) { return g.name; }).join('、');
    } else if (wmState.mode === 'ops') {
      msg = '已按文字特征隐藏水印（' + wmState.strings.size + ' 组，' + wmState.opMatches + ' 处绘制）';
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
    // 水印过滤走同一份“按页预计算”的下标集：高分辨率重渲染也不会把水印带进 OCR 图
    const hiResParams = {
      canvasContext: ctx,
      viewport: viewport,
      transform: [1, 0, 0, 1, -(rect.left || 0) * factor, -(rect.top || 0) * factor],
      background: 'rgb(255,255,255)'
    };
    const hiResDrop = wmEnabled() && wmState.docHasWatermark ? wmPageOpSets.get(pageNumber) : null;
    if (hiResDrop && hiResDrop.size) {
      hiResParams.operationsFilter = function (index) {
        return !hiResDrop.has(index);
      };
    }
    await page.render(hiResParams).promise;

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
