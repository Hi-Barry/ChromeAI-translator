/**
 * 水印识别模块（纯逻辑，双模式加载：浏览器全局 + node:test）
 *
 * 背景
 * ----
 * 早期实现是"渲染完成后把浅色像素刷白"。实测在真实规格书上它有两个致命问题：
 *   1. 会连带刷掉内容（页眉/红色商标）：页眉暗像素 9904 → 6161，彩色像素 10830 → 3078；
 *   2. 时序竞态：水印与页眉都排在内容流末尾绘制，过滤跑在 pagerendered 之后，
 *      慢机器上随后一次重绘会让水印"复活"，快机器上则把页眉抹掉。
 *
 * PDF 规范里没有"水印"对象，所以只能按结构找证据。社区（PDFBox RemoveAllText、
 * pdf-strip-watermark、PyMuPDF #2823）公认的可靠顺序是：
 *   ① 可选内容图层（OCG）→ ② Form XObject / 内容流算子 → ③ 像素（只给图片型兜底）
 *
 * 本模块只提供"判定"用的纯函数，不碰 DOM / chrome API：
 *   - 图层名匹配、OCG order 树遍历
 *   - 文本 item 的旋转/字号/重复度判定（供文本层剔除）
 *   - 算子列表走查（供 pdf.js 的 operationsFilter 精确跳过水印绘制）
 *   - 像素兜底的安全阈值校验（暗像素/彩色像素不得减少）
 */

var WatermarkKit = (function () {
  'use strict';

  // 图层名里出现这些词，基本可以断定是水印层（Word/Office、Acrobat 等导出工具都这么命名）
  var LAYER_NAME_PATTERN = /(watermark|confidential|confidencial|draft|sample|specimen|preview|evaluation|水印|机密|内部|样品|样张|草稿)/i;

  var DEFAULTS = {
    // 旋转偏离正交（0°/90°）超过这个角度才算"斜角"
    minOffAxis: 8,
    // 超过这个角度说明是竖排文字，不是斜角水印
    maxOffAxis: 82,
    // 字号至少是正文中位字号的多少倍
    minSizeRatio: 1.8,
    // 字号绝对下限（pt）：正文中位数不可靠时的兜底
    minSizePt: 18,
    // 填充亮度 ≥ 此值视为浅色水印（#85878b = 135）
    lightLuma: 110,
    // 绘制 alpha < 此值视为半透明水印（ca=0.2 的黑字渲染成 204）
    lowAlpha: 0.5,
    // 一页至少命中多少处才认为是水印（避免误杀单个斜排标题）
    minMatchesPerPage: 2
  };

  function withDefaults(opts) {
    var out = {};
    Object.keys(DEFAULTS).forEach(function (k) { out[k] = DEFAULTS[k]; });
    if (opts) {
      Object.keys(opts).forEach(function (k) {
        if (opts[k] !== undefined && opts[k] !== null) out[k] = opts[k];
      });
    }
    return out;
  }

  // ==================== 几何与文本判定 ====================

  /**
   * 旋转角到最近正交方向的偏离量：0° / 90° → 0，45° / 135° → 45。
   * @param {number} deg 角度（度）
   * @returns {number} 0..45
   */
  function rotationOffAxis(deg) {
    if (typeof deg !== 'number' || !isFinite(deg)) return 0;
    var m = ((deg % 90) + 90) % 90;
    return Math.min(m, 90 - m);
  }

  /**
   * 文本 item 的旋转角（来自 PDF.js getTextContent 的 transform 矩阵）。
   * @param {{transform?: ArrayLike<number>}} item
   * @returns {number} 角度（度）
   */
  function itemRotation(item) {
    var t = item && item.transform;
    if (!t || t.length < 4) return 0;
    return Math.atan2(t[1], t[0]) * 180 / Math.PI;
  }

  /**
   * 文本 item 的字号（pt）：取 height 与变换矩阵垂直分量的较大者。
   * @param {{height?: number, transform?: ArrayLike<number>}} item
   * @returns {number}
   */
  function itemSize(item) {
    var t = item && item.transform;
    var h = item && typeof item.height === 'number' ? item.height : 0;
    var fromMatrix = t && t.length >= 4 ? Math.sqrt(t[2] * t[2] + t[3] * t[3]) : 0;
    return Math.max(h, fromMatrix);
  }

  /**
   * 正文中位字号：只用非斜角的文本 item 参与统计（水印本身会把中位数抬高）。
   * @param {Array} items getTextContent().items
   * @param {Object} [opts]
   * @returns {number} 无可用样本时返回 0
   */
  function bodyMedianSize(items, opts) {
    var o = withDefaults(opts);
    var sizes = [];
    (items || []).forEach(function (it) {
      if (!it || !it.str || !String(it.str).trim()) return;
      if (isDiagonal(itemRotation(it), o)) return;
      var s = itemSize(it);
      if (s > 0) sizes.push(s);
    });
    if (!sizes.length) return 0;
    sizes.sort(function (a, b) { return a - b; });
    return sizes[Math.floor(sizes.length / 2)];
  }

  function isDiagonal(deg, opts) {
    var a = rotationOffAxis(deg);
    return a >= opts.minOffAxis && a <= opts.maxOffAxis;
  }

  /**
   * 判断单个文本 item 是否是水印文字（只看几何：斜角 + 大字号）。
   * 颜色/透明度信息不在这里（getTextContent 不提供），由算子走查负责。
   * @param {Object} item
   * @param {number} median 正文中位字号
   * @param {Object} [opts]
   * @returns {boolean}
   */
  function isWatermarkTextItem(item, median, opts) {
    if (!item || !item.str || !String(item.str).trim()) return false;
    var o = withDefaults(opts);
    if (!isDiagonal(itemRotation(item), o)) return false;
    var threshold = Math.max(o.minSizePt, (median || 0) * o.minSizeRatio);
    return itemSize(item) >= threshold;
  }

  /**
   * 在一页的文本 item 里找出水印候选。
   * @param {Array} items
   * @param {Object} [opts]
   * @returns {{median: number, candidates: Array<{str: string, offAxis: number, size: number}>}}
   */
  function collectTextCandidates(items, opts) {
    var o = withDefaults(opts);
    var median = bodyMedianSize(items, o);
    var candidates = [];
    (items || []).forEach(function (it) {
      if (!isWatermarkTextItem(it, median, o)) return;
      candidates.push({
        str: String(it.str),
        offAxis: Math.round(rotationOffAxis(itemRotation(it))),
        size: Math.round(itemSize(it) * 10) / 10
      });
    });
    return { median: median, candidates: candidates };
  }

  /**
   * 跨页学习水印字符串：同一字符串在 ≥2 页出现，或单页内重复 ≥2 次。
   * 这样既能抓到"Greatwall Power Supply"（每页 2 次），也能抓到
   * "Alibaba for RD team eyesonly"（每页 1 次、66 页都有）。
   * @param {Array<{items: Array}>} pages 每页的 {items}
   * @param {Object} [opts]
   * @returns {{strings: Set<string>, pagesHit: number, totalMatches: number}}
   */
  function learnWatermarkStrings(pages, opts) {
    var o = withDefaults(opts);
    var perPageCount = new Map();
    var totalMatches = 0;
    (pages || []).forEach(function (page) {
      var seen = new Map();
      collectTextCandidates(page && page.items, o).candidates.forEach(function (c) {
        var key = normalizeString(c.str);
        if (!key) return;
        seen.set(key, (seen.get(key) || 0) + 1);
        totalMatches++;
      });
      seen.forEach(function (count, key) {
        if (!perPageCount.has(key)) perPageCount.set(key, { pages: 0, maxPerPage: 0 });
        var rec = perPageCount.get(key);
        rec.pages += 1;
        rec.maxPerPage = Math.max(rec.maxPerPage, count);
      });
    });
    var raw = [];
    perPageCount.forEach(function (rec, key) {
      if (rec.pages >= 2 || rec.maxPerPage >= 2) raw.push(key);
    });
    // 过滤碎片：水印文字常被分成很多短 item（实测原理图会学到 "a"/"r"/"e"）。
    // 太短的键会在文本层剔除/strictly 匹配时误伤正文，所以：① 至少 4 个字符；
    // ② 被更长键包含的也丢掉（只保留最长的那一份）。
    var filtered = raw.filter(function (k) { return k.length >= 4; });
    var strings = new Set(filtered.filter(function (k) {
      return !filtered.some(function (o) { return o !== k && o.length > k.length && o.indexOf(k) !== -1; });
    }));
    var pagesHit = 0;
    strings.forEach(function (k) {
      var rec = perPageCount.get(k);
      if (rec) pagesHit = Math.max(pagesHit, rec.pages);
    });
    return { strings: strings, pagesHit: pagesHit, totalMatches: totalMatches };
  }

  function normalizeString(str) {
    return String(str == null ? '' : str).replace(/\s+/g, ' ').trim();
  }

  // ==================== 可选内容图层（OCG） ====================

  /**
   * 递归遍历 optionalContentConfig.getOrder() 的树，收集图层 id。
   * 注意：pdf.js 的 getGroups() 只返回已初始化的组，未初始化的组只能从 order 树里拿到，
   * 所以必须走 order 而不是 getGroups()（实测 getGroups() 对 CRPS 规格书返回 0 条）。
   * @param {*} order
   * @param {string[]} out
   * @returns {string[]}
   */
  function walkOcgOrder(order, out) {
    var acc = out || [];
    if (!order) return acc;
    if (typeof order === 'string') {
      acc.push(order);
      return acc;
    }
    if (Array.isArray(order)) {
      order.forEach(function (node) { walkOcgOrder(node, acc); });
      return acc;
    }
    if (typeof order === 'object') {
      if (typeof order.id === 'string') acc.push(order.id);
      if (order.order) walkOcgOrder(order.order, acc);
    }
    return acc;
  }

  /**
   * 找出疑似水印图层：组名命中 LAYER_NAME_PATTERN。
   * @param {{order?: *, getGroup?: function(string): Object}} config optionalContentConfig
   * @param {Object} [opts]
   * @returns {Array<{id: string, name: string}>}
   */
  function findWatermarkLayers(config, opts) {
    var o = withDefaults(opts);
    if (!config) return [];
    var ids = walkOcgOrder(typeof config.getOrder === 'function' ? config.getOrder() : config.order, []);
    var found = [];
    var seen = new Set();
    ids.forEach(function (id) {
      if (seen.has(id)) return;
      seen.add(id);
      var group = null;
      try {
        group = typeof config.getGroup === 'function' ? config.getGroup(id) : null;
      } catch (e) {
        group = null;
      }
      var name = group && typeof group.name === 'string' ? group.name : '';
      if (name && LAYER_NAME_PATTERN.test(name)) {
        found.push({ id: id, name: name });
      }
    });
    void o;
    return found;
  }

  function isWatermarkLayerName(name) {
    return typeof name === 'string' && LAYER_NAME_PATTERN.test(name);
  }

  // ==================== 算子走查（供 operationsFilter 使用） ====================

  function isMatrix(m) {
    return !!m && typeof m.length === 'number' && m.length >= 4;
  }

  /**
   * 安全比较算子：OPS 里缺失的键（undefined）不得与数字/undefined 算子误匹配。
   * 不同 pdf.js 版本 OPS 键集合会变（如 6.5 已无 beginSMask/beginMask），
   * 所以每次比较都要求 OPS[key] 是有效数字。
   * @param {*} fn
   * @param {Object} OPS
   * @param {string} key
   * @returns {boolean}
   */
  function isOp(fn, OPS, key) {
    return typeof fn === 'number' && !!OPS && typeof OPS[key] === 'number' && fn === OPS[key];
  }

  function mul(m, n) {
    return [
      m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
      m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
      m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]
    ];
  }

  /**
   * '#rrggbb' → 平均亮度 0..255。
   * @param {*} fill
   * @returns {number} 解析失败返回 -1
   */
  function fillLuma(fill) {
    var hex = null;
    if (typeof fill === 'string' && /^#[0-9a-f]{6}$/i.test(fill)) {
      hex = parseInt(fill.slice(1), 16);
    } else if (Array.isArray(fill) && fill.length >= 3) {
      return (fill[0] + fill[1] + fill[2]) / 3;
    }
    if (hex === null) return -1;
    return (((hex >> 16) & 255) + ((hex >> 8) & 255) + (hex & 255)) / 3;
  }

  /**
   * setGState 参数 → 当前非描边 alpha。pdf.js 的格式：[[['ca', 0.2]]]
   * @param {*} arg
   * @param {number} current
   * @returns {number}
   */
  function alphaFromGState(arg, current) {
    if (!arg) return current;
    var groups = Array.isArray(arg) ? arg : [arg];
    for (var i = 0; i < groups.length; i++) {
      var list = groups[i];
      if (!Array.isArray(list)) continue;
      for (var j = 0; j < list.length; j++) {
        var pair = list[j];
        if (Array.isArray(pair) && pair[0] === 'ca' && typeof pair[1] === 'number') return pair[1];
      }
    }
    return current;
  }

  /**
   * 走查 pdf.js 算子列表，找出水印文字的 showText 下标。
   *
   * 判据（三项同时满足）：
   *   ① 旋转偏离正交 8°–82°（斜角）
   *   ② 字号 ≥ max(minSizePt, minSizeRatio × 该页文字中位字号)
   *   ③ 填充浅色（luma ≥ lightLuma）或 绘制 alpha < lowAlpha
   * 且命中数 ≥ minMatchesPerPage（避免误杀单个斜排标题）。
   *
   * @param {Array<number>} fnArray
   * @param {Array} argsArray
   * @param {Object} OPS pdf.js 的 OPS 常量表
   * @param {Object} [opts]
   * @returns {{indices: number[], matches: Array, medianSize: number}}
   */
  function opWatermarkIndices(fnArray, argsArray, OPS, opts) {
    var o = withDefaults(opts);
    var ctm = [1, 0, 0, 1, 0, 0];
    var tm = [1, 0, 0, 1, 0, 0];
    var fill = '#000000';
    var alpha = 1;
    var fontSize = 12;
    var stack = [];
    var samples = [];

    if (!fnArray || !argsArray || !OPS) return { indices: [], matches: [], medianSize: 0 };

    for (var i = 0; i < fnArray.length; i++) {
      var fn = fnArray[i];
      var arg = argsArray[i];

      if (isOp(fn, OPS, 'save')) {
        stack.push([ctm.slice(), tm.slice(), fill, alpha, fontSize]);
      } else if (isOp(fn, OPS, 'restore')) {
        var s = stack.pop();
        if (s) { ctm = s[0]; tm = s[1]; fill = s[2]; alpha = s[3]; fontSize = s[4]; }
      } else if (isOp(fn, OPS, 'transform')) {
        if (isMatrix(arg)) ctm = mul(ctm, arg);
      } else if (isOp(fn, OPS, 'paintFormXObjectBegin') || isOp(fn, OPS, 'beginGroup') ||
                 isOp(fn, OPS, 'beginAnnotation') || isOp(fn, OPS, 'beginSMask') ||
                 isOp(fn, OPS, 'beginMask')) {
        // 这些算子在 pdf.js 内部都会隐式 this.save()，内容结束时再 restore。
        // 不算进来会把组内的旋转/alpha 泄漏到后面的内容上（实测会把页眉误判成水印）。
        stack.push([ctm.slice(), tm.slice(), fill, alpha, fontSize]);
        if (isOp(fn, OPS, 'paintFormXObjectBegin') && isMatrix(arg)) ctm = mul(ctm, arg);
      } else if (isOp(fn, OPS, 'paintFormXObjectEnd') || isOp(fn, OPS, 'endGroup') ||
                 isOp(fn, OPS, 'endAnnotation') || isOp(fn, OPS, 'endSMask') ||
                 isOp(fn, OPS, 'endMask')) {
        var f = stack.pop();
        if (f) { ctm = f[0]; tm = f[1]; fill = f[2]; alpha = f[3]; fontSize = f[4]; }
      } else if (isOp(fn, OPS, 'beginText')) {
        tm = [1, 0, 0, 1, 0, 0];
      } else if (isOp(fn, OPS, 'setTextMatrix')) {
        if (isMatrix(arg)) tm = [arg[0], arg[1], arg[2], arg[3], arg[4], arg[5]];
      } else if (isOp(fn, OPS, 'moveText') || isOp(fn, OPS, 'setLeadingMoveText')) {
        if (isMatrix(arg)) tm = mul(tm, [1, 0, 0, 1, arg[0], arg[1]]);
      } else if (isOp(fn, OPS, 'setFont')) {
        if (Array.isArray(arg) && typeof arg[1] === 'number') fontSize = arg[1];
      } else if (isOp(fn, OPS, 'setFillRGBColor')) {
        fill = typeof arg === 'string' ? arg : (Array.isArray(arg) ? arg.slice(0, 3) : fill);
      } else if (isOp(fn, OPS, 'setFillGray')) {
        fill = typeof arg === 'number' ? [arg * 255, arg * 255, arg * 255] : fill;
      } else if (isOp(fn, OPS, 'setGState')) {
        alpha = alphaFromGState(arg, alpha);
      } else if (isOp(fn, OPS, 'showText') || isOp(fn, OPS, 'showSpacedText') ||
                 isOp(fn, OPS, 'nextLineShowText') || isOp(fn, OPS, 'nextLineSetSpacingShowText')) {
        var m = mul(ctm, tm);
        var deg = Math.atan2(m[1], m[0]) * 180 / Math.PI;
        var mScale = Math.sqrt(m[2] * m[2] + m[3] * m[3]);
        // 字号有两种生成器习惯，必须先判定这份文档用的是哪种，否则字号完全不可比：
        //   ① Tf 定字号、Tm 保持单位矩阵（Word 导出：Tm 比例 ≈ 1，字号 = fontSize × 比例）
        //   ② Tm 自带字号（CAD/原理图：Tm 比例就是字号，再乘 fontSize 会平方化）
        // 判据：非斜角样本的 Tm 比例中位数。≈1 走 ①，否则走 ②。
        samples.push({
          index: i,
          offAxis: rotationOffAxis(deg),
          mScale: mScale,
          fontSize: fontSize,
          size: mScale,
          luma: fillLuma(fill),
          alpha: alpha
        });
      }
    }

    // 判定字号约定：非斜角样本的 Tm 比例中位数 ≈ 1 → 字号写在 Tf 里
    var straight = samples.filter(function (x) { return x.offAxis < o.minOffAxis && x.mScale > 0; });
    var scales = straight.map(function (x) { return x.mScale; }).sort(function (a, b) { return a - b; });
    var medScale = scales.length ? scales[Math.floor(scales.length / 2)] : 1;
    var useTf = !(medScale > 1.5);
    samples.forEach(function (x) {
      x.size = useTf ? x.fontSize * x.mScale : x.mScale;
    });

    // 该页文字中位字号（只看非斜角样本）
    var sizes = straight.map(function (x) { return x.size; })
      .filter(function (x) { return x > 0; })
      .sort(function (a, b) { return a - b; });
    var median = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
    // 有中位数时按比例判定（文档内可比）；没有正文样本时才用绝对下限兜底
    var sizeThreshold = median > 0 ? Math.max(o.minSizePt * 0.5, median * o.minSizeRatio) : o.minSizePt;

    var matches = samples.filter(function (x) {
      if (x.offAxis < o.minOffAxis || x.offAxis > o.maxOffAxis) return false;
      if (!(x.size >= sizeThreshold)) return false;
      var lightFill = x.luma >= 0 && x.luma >= o.lightLuma;
      var translucent = x.alpha < o.lowAlpha;
      return lightFill || translucent;
    });

    if (matches.length < o.minMatchesPerPage) {
      return { indices: [], matches: [], medianSize: median };
    }
    return {
      indices: matches.map(function (x) { return x.index; }),
      matches: matches,
      medianSize: median
    };
  }

  // ==================== 选区区域映射、像素洗白与页级统计 ====================

  function clampNum(v, min, max) {
    return v < min ? min : (v > max ? max : v);
  }

  /**
   * 把页面 CSS 坐标下的矩形区域（相对页面左上角）映射到目标 canvas 像素坐标并裁剪。
   * 页面遮罩层与高清 OCR 临时 canvas 共用：选区平移后乘倍率，再裁剪到画布边界；
   * 完全落在选区外（或裁剪后为空）的区域直接丢弃。
   *
   * @param {Array<{x0:number,y0:number,x1:number,y1:number}>} regions
   * @param {Object} opts
   * @param {number} [opts.selectionLeft=0] 选区左上角在页面 CSS 坐标里的 x
   * @param {number} [opts.selectionTop=0] 选区左上角在页面 CSS 坐标里的 y
   * @param {number} [opts.scaleX=1] 横向倍率（canvas 像素 / CSS 像素）
   * @param {number} [opts.scaleY] 纵向倍率，缺省与 scaleX 相同
   * @param {number} opts.canvasWidth 目标 canvas 宽度（像素）
   * @param {number} opts.canvasHeight 目标 canvas 高度（像素）
   * @returns {Array<{x0:number,y0:number,x1:number,y1:number}>}
   */
  function mapRegionsToCanvas(regions, opts) {
    var o = opts || {};
    var sl = typeof o.selectionLeft === 'number' && isFinite(o.selectionLeft) ? o.selectionLeft : 0;
    var st = typeof o.selectionTop === 'number' && isFinite(o.selectionTop) ? o.selectionTop : 0;
    var sx = typeof o.scaleX === 'number' && isFinite(o.scaleX) ? o.scaleX : 1;
    var sy = typeof o.scaleY === 'number' && isFinite(o.scaleY) ? o.scaleY : sx;
    var W = typeof o.canvasWidth === 'number' && isFinite(o.canvasWidth) ? o.canvasWidth : Infinity;
    var H = typeof o.canvasHeight === 'number' && isFinite(o.canvasHeight) ? o.canvasHeight : Infinity;
    var out = [];
    (regions || []).forEach(function (r) {
      if (!r) return;
      var x0 = clampNum(Math.round((r.x0 - sl) * sx), 0, W);
      var y0 = clampNum(Math.round((r.y0 - st) * sy), 0, H);
      var x1 = clampNum(Math.round((r.x1 - sl) * sx), 0, W);
      var y1 = clampNum(Math.round((r.y1 - st) * sy), 0, H);
      if (x1 <= x0 || y1 <= y0) return;
      out.push({ x0: x0, y0: y0, x1: x1, y1: y1 });
    });
    return out;
  }

  /**
   * 在给定 canvas 像素区域内把“浅色 + 中性色”像素刷白。
   * 阈值沿用安全规则：luma(max) < 110 的深色正文/线条保留，通道差 > 40 的彩色保留。
   * 只遍历传入的 regions，区域外像素一个都不碰。
   *
   * @param {Uint8ClampedArray|Array<number>} data RGBA 像素数据
   * @param {number} width
   * @param {number} height
   * @param {Array<{x0:number,y0:number,x1:number,y1:number}>} regions canvas 像素坐标区域
   * @param {Object} [opts]
   * @returns {number} 实际被刷白的像素数
   */
  function whitenRegions(data, width, height, regions, opts) {
    if (!data || !width || !height || !regions || !regions.length) return 0;
    var lightLuma = opts && typeof opts.lightLuma === 'number' ? opts.lightLuma : 110;
    var chromaLimit = opts && typeof opts.chromaMax === 'number' ? opts.chromaMax : 40;
    var changed = 0;
    for (var k = 0; k < regions.length; k++) {
      var r = regions[k];
      if (!r) continue;
      var x0 = clampNum(r.x0 | 0, 0, width);
      var y0 = clampNum(r.y0 | 0, 0, height);
      var x1 = clampNum(r.x1 | 0, 0, width);
      var y1 = clampNum(r.y1 | 0, 0, height);
      for (var y = y0; y < y1; y++) {
        for (var x = x0; x < x1; x++) {
          var i = (y * width + x) * 4;
          if (i + 2 >= data.length) continue;
          var mx = Math.max(data[i], data[i + 1], data[i + 2]);
          var mn = Math.min(data[i], data[i + 1], data[i + 2]);
          if (mx < lightLuma) continue;
          if (mx - mn > chromaLimit) continue;
          if (data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255) continue;
          data[i] = 255; data[i + 1] = 255; data[i + 2] = 255;
          changed++;
        }
      }
    }
    return changed;
  }

  /**
   * 页级遮罩统计器：按页号集合统计唯一被遮罩页数，
   * 像素按页记录并在同一页重新应用时替换旧值（避免重渲染重复累加）。
   * @returns {{record: function(number, number): void, pageCount: function(): number, totalPixels: function(): number, pages: function(): number[]}}
   */
  function createMaskStats() {
    var pageSet = new Set();
    var pixelsByPage = new Map();
    return {
      record: function (pageNumber, pixels) {
        var n = Number(pageNumber);
        var p = Number(pixels);
        if (!isFinite(n) || n <= 0) return;
        if (!isFinite(p) || p <= 0) return;
        pageSet.add(n);
        pixelsByPage.set(n, p);
      },
      pageCount: function () {
        return pageSet.size;
      },
      totalPixels: function () {
        var total = 0;
        pixelsByPage.forEach(function (v) { total += v; });
        return total;
      },
      pages: function () {
        return Array.from(pageSet).sort(function (a, b) { return a - b; });
      }
    };
  }

  // ==================== 像素兜底的安全校验 ====================

  /**
   * 统计"内容像素"：暗像素（luma < 186）与彩色像素（通道差 > 26）。
   * 用于像素兜底的前后对比，确保没有误伤正文/商标。
   * @param {Uint8ClampedArray} data RGBA
   * @param {Object} [opts]
   * @returns {{total: number, dark: number, chroma: number}}
   */
  function countContentPixels(data, opts) {
    var o = withDefaults(opts);
    var darkLuma = opts && typeof opts.darkLuma === 'number' ? opts.darkLuma : 186;
    var chromaLimit = opts && typeof opts.chromaLimit === 'number' ? opts.chromaLimit : 26;
    var dark = 0;
    var chroma = 0;
    var total = 0;
    if (!data) return { total: 0, dark: 0, chroma: 0 };
    for (var i = 0; i + 3 < data.length; i += 4) {
      var r = data[i], g = data[i + 1], b = data[i + 2];
      var max = Math.max(r, g, b);
      var min = Math.min(r, g, b);
      total++;
      if (max < darkLuma) dark++;
      if (max - min > chromaLimit) chroma++;
    }
    void o;
    return { total: total, dark: dark, chroma: chroma };
  }

  /**
   * 像素兜底是否安全：暗像素与彩色像素的数量不得减少超过 ratio。
   * @param {{dark: number, chroma: number}} before
   * @param {{dark: number, chroma: number}} after
   * @param {number} [ratio=0.002]
   * @returns {boolean}
   */
  function isPixelDeltaSafe(before, after, ratio) {
    var limit = typeof ratio === 'number' ? ratio : 0.002;
    if (!before || !after) return false;
    if (!before.total) return false;
    var allowed = Math.max(1, Math.floor(before.total * limit));
    if (before.dark - after.dark > allowed) return false;
    if (before.chroma - after.chroma > allowed) return false;
    return true;
  }

  return {
    LAYER_NAME_PATTERN: LAYER_NAME_PATTERN,
    DEFAULTS: DEFAULTS,
    rotationOffAxis: rotationOffAxis,
    itemRotation: itemRotation,
    itemSize: itemSize,
    bodyMedianSize: bodyMedianSize,
    isWatermarkTextItem: isWatermarkTextItem,
    collectTextCandidates: collectTextCandidates,
    learnWatermarkStrings: learnWatermarkStrings,
    normalizeString: normalizeString,
    walkOcgOrder: walkOcgOrder,
    findWatermarkLayers: findWatermarkLayers,
    isWatermarkLayerName: isWatermarkLayerName,
    fillLuma: fillLuma,
    alphaFromGState: alphaFromGState,
    opWatermarkIndices: opWatermarkIndices,
    mapRegionsToCanvas: mapRegionsToCanvas,
    whitenRegions: whitenRegions,
    createMaskStats: createMaskStats,
    countContentPixels: countContentPixels,
    isPixelDeltaSafe: isPixelDeltaSafe
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = WatermarkKit;
}
