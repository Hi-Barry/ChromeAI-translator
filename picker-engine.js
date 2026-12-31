/**
 * 区块选区引擎（HTML 语义块模型 / 文本净化 / 空间快照 / 坐标命中 / 容器升降级）
 *
 * 规格 #99：把「鼠标移动时临时爬树猜节点 + 特定网站类名补丁 + 无限距离吸附」
 * 收敛成一个与网站无关、进入选区即建立快照、悬停只做内存几何命中的纯逻辑模块。
 *
 * 三级语义块模型：
 *   1. 显式原子语义块：P/H1-H6/LI/TD/TH/BLOCKQUOTE/SUMMARY/DT/DD/FIGCAPTION/CAPTION
 *   2. 隐式叶子文本块：DIV/SECTION/ARTICLE/ASIDE（以及无文本块祖先时的 SPAN）
 *   3. 可升级分组容器：包住 2..MAX_CONTAINER_BLOCKS 个原子块的非外壳祖先
 *      （正文根 ARTICLE / role=article 最多 MAX_CONTENT_ROOT_BLOCKS 个块，
 *      否则长 README 这类整篇正文会被块数上限挡掉），
 *      只在主动 expandSelection 时使用，绝不参与悬停自动命中
 *
 * 公开接口：
 *   PickerEngine.MAX_CONTAINER_BLOCKS / MAX_CONTENT_ROOT_BLOCKS / EDGE_TOLERANCE_PX /
 *                MIN_NATURAL_LETTERS / MIN_TEXT_LENGTH / CONTAINER_KEEP_MARGIN_PX
 *   PickerEngine.createPickerEngine(options?) -> Engine
 *     Engine.collectBlocks(root?, options?) -> Block[]
 *     Engine.getBlocks() -> Block[]
 *     Engine.pickAtPoint(x, y, options?) -> Selection | null
 *     Engine.expandSelection(selection, delta) -> Selection | null
 *     Engine.extractText(element, options?) -> ExtractResult
 *     Engine.refreshRects() -> void
 *     Engine.isSelectionValid(selection) -> boolean
 *     Engine.invalidate() -> void
 *
 * DOM 访问面刻意收窄（Node 可测 + 热路径零样式/布局读取）：
 *   仅使用 el.tagName / el.nodeType / el.nodeValue / el.parentElement /
 *   el.childNodes / el.getAttribute(name) / el.isConnected，以及注入适配器
 *   doc / styleOf / rectOf / hitTest / viewport / scroll。
 *   不使用 querySelector / matches / closest / classList / el.id / el.className。
 *
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 顶层无 chrome/window/document 依赖，纯逻辑（不会打印任何用户文本）。
 */

var PickerEngine = (function () {
  'use strict';

  // 与 code-fragments.js 同一占位符格式 `[[cN]]`
  var CodeFragmentsRef;
  if (typeof module !== 'undefined' && module.exports) {
    CodeFragmentsRef = require('./code-fragments.js').CodeFragments;
  } else {
    CodeFragmentsRef = typeof CodeFragments !== 'undefined' ? CodeFragments : null;
  }

  // ==================== 公开常量 ====================

  var MAX_CONTAINER_BLOCKS = 30;
  // 正文根容器（ARTICLE / role=article）是整篇正文的天然边界，不受 30 块的分组上限
  // 限制：真实 GitHub README 动辄上百个段落/表格单元格，否则整个 README 无法一次框选。
  var MAX_CONTENT_ROOT_BLOCKS = 500;
  var EDGE_TOLERANCE_PX = 8;
  var MIN_NATURAL_LETTERS = 2;
  var MIN_TEXT_LENGTH = 2;
  var CONTAINER_KEEP_MARGIN_PX = 24;

  // ==================== 标签 / 角色集合 ====================

  function makeSet(list) {
    var set = Object.create(null);
    for (var i = 0; i < list.length; i++) set[list[i]] = true;
    return set;
  }

  // 行内格式标签：被最近的文本块祖先吸收，绝不独立成为原子块（SPAN 例外见遍历）
  var INLINE_TAGS = makeSet([
    'A', 'STRONG', 'EM', 'CODE', 'SPAN', 'B', 'I', 'MARK', 'SMALL', 'SUB', 'SUP',
    'TIME', 'ABBR', 'U', 'S', 'DEL', 'INS', 'KBD', 'SAMP', 'VAR', 'CITE', 'Q',
    'BR', 'WBR', 'IMG'
  ]);

  // 块级标签（用于语义分类；显式/隐式叶子之外的结构型标签只下钻）
  var BLOCK_TAGS = makeSet([
    'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'DL', 'LI', 'TABLE',
    'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'BLOCKQUOTE', 'PRE', 'DIV',
    'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'NAV', 'MAIN', 'FORM',
    'FIELDSET', 'FIGURE', 'FIGCAPTION', 'DETAILS', 'SUMMARY', 'HR', 'CAPTION',
    'DT', 'DD'
  ]);

  // 第一级：显式原子语义块
  var EXPLICIT_BLOCKS = makeSet([
    'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TD', 'TH', 'BLOCKQUOTE',
    'SUMMARY', 'DT', 'DD', 'FIGCAPTION', 'CAPTION'
  ]);

  // 第二级：隐式叶子候选标签（SPAN 只有在无文本块祖先时才会走到这一步）
  var IMPLICIT_LEAF_TAGS = makeSet(['DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'SPAN']);

  // 在 hasBlockLevelDescendant 中算作「块级后代」的隐式容器标签
  var IMPLICIT_BLOCK_TAGS = makeSet(['DIV', 'SECTION', 'ARTICLE', 'ASIDE']);

  // 第三级：可升级分组容器标签白名单（不含 TD/TH、MAIN/BODY/HTML）
  var ALLOWED_CONTAINER_TAGS = makeSet([
    'UL', 'OL', 'DL', 'TABLE', 'TBODY', 'THEAD', 'TFOOT', 'TR', 'BLOCKQUOTE',
    'DIV', 'SECTION', 'ASIDE', 'ARTICLE', 'DETAILS', 'FIGURE', 'LI'
  ]);

  var MEDIA_TAGS = makeSet([
    'IMG', 'PICTURE', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'SVG'
  ]);

  var STRUCTURAL_EXCLUDED_TAGS = makeSet(['PRE', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

  var CONTROL_TAGS = makeSet(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION']);

  // 绝对交互控件角色（始终排除）
  var CONTROL_ROLES = makeSet([
    'button', 'tab', 'switch', 'checkbox', 'radio', 'menuitem', 'menu', 'menubar',
    'toolbar', 'tablist', 'combobox', 'slider', 'spinbutton'
  ]);

  // 界面区角色（整棵子树按控件附属排除）
  var INTERFACE_ROLES = makeSet([
    'navigation', 'tablist', 'menubar', 'toolbar', 'menu', 'banner', 'contentinfo'
  ]);

  // 合并后的排除角色集合
  var EXCLUDED_ROLES = Object.create(null);
  (function () {
    var k;
    for (k in CONTROL_ROLES) EXCLUDED_ROLES[k] = true;
    for (k in INTERFACE_ROLES) EXCLUDED_ROLES[k] = true;
  })();

  // 容器外壳判定用的 landmark 角色集合
  var LANDMARK_ROLES = INTERFACE_ROLES;

  var SR_ONLY_CLASS_PATTERNS = [
    'sr-only', 'visually-hidden', 'visuallyhidden', 'screen-reader',
    'element-invisible', 'cdk-visually-hidden'
  ];

  var EXTENSION_UI_CLASS_TOKENS = makeSet([
    'ai-picker-overlay', 'ai-translate-fab', 'ai-fab-menu', 'ai-translation',
    'ai-pdf-translation', 'ai-pdf-translation-pending'
  ]);

  // 选区 -> 所属快照（快照重建后旧选区必须失效）
  var selectionSnapshots = new WeakMap();

  // ==================== 基础 DOM 读取（只用收窄后的访问面） ====================

  function getAttr(el, name) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    var value = el.getAttribute(name);
    return value === undefined ? null : value;
  }

  function hasAttr(el, name) {
    return getAttr(el, name) !== null;
  }

  function getId(el) {
    var id = getAttr(el, 'id');
    return id === null ? '' : String(id);
  }

  function getTag(el) {
    if (!el || !el.tagName) return '';
    return String(el.tagName).toUpperCase();
  }

  function getRole(el) {
    var role = getAttr(el, 'role');
    if (role === null) return '';
    var raw = String(role).trim().toLowerCase();
    if (!raw) return '';
    var parts = raw.split(/\s+/);
    return parts[0] || '';
  }

  function hasContentEditable(el) {
    var value = getAttr(el, 'contenteditable');
    if (value === null) return false;
    return String(value).trim().toLowerCase() !== 'false';
  }

  /**
   * 类名标记位：1 = 屏读专用，2 = tooltip 类名，4 = 扩展自身 UI。
   * 只读元素自身 class 属性（仅 getAttribute，不读 className/classList）。
   */
  function classFlags(el) {
    var raw = getAttr(el, 'class');
    if (raw === null || raw === '') return 0;
    var tokens = String(raw).split(/\s+/);
    var flags = 0;
    for (var i = 0; i < tokens.length; i++) {
      var token = tokens[i];
      if (!token) continue;
      var lower = token.toLowerCase();
      if (EXTENSION_UI_CLASS_TOKENS[lower]) flags |= 4;
      if (lower.indexOf('tooltip') !== -1) flags |= 2;
      for (var j = 0; j < SR_ONLY_CLASS_PATTERNS.length; j++) {
        if (lower.indexOf(SR_ONLY_CLASS_PATTERNS[j]) !== -1) {
          flags |= 1;
          break;
        }
      }
    }
    return flags;
  }

  function isForbiddenByAttributes(el) {
    if (hasAttr(el, 'hidden')) return true;
    var ariaHidden = getAttr(el, 'aria-hidden');
    if (ariaHidden !== null && String(ariaHidden).trim().toLowerCase() === 'true') return true;
    if (getRole(el) === 'tooltip') return true;
    var dataComponent = getAttr(el, 'data-component');
    if (dataComponent !== null && String(dataComponent).trim().toLowerCase() === 'tooltip') return true;
    if (hasAttr(el, 'data-ai-translated')) return true;
    if (classFlags(el)) return true;
    if (getId(el) === 'ai-translate-toast') return true;
    return false;
  }

  function isControlLike(el) {
    var tag = getTag(el);
    if (CONTROL_TAGS[tag]) return true;
    if (hasContentEditable(el)) return true;
    var role = getRole(el);
    if (role && EXCLUDED_ROLES[role]) return true;
    return false;
  }

  function isAriaReferenceSource(el) {
    if (isControlLike(el)) return true;
    if (getTag(el) === 'A' && hasAttr(el, 'href')) return true;
    return false;
  }

  function hasElementChildren(el) {
    var children = el.childNodes || [];
    for (var i = 0; i < children.length; i++) {
      if (children[i].nodeType === 1) return true;
    }
    return false;
  }

  function isAncestorOrSelf(ancestor, node) {
    var current = node;
    while (current) {
      if (current === ancestor) return true;
      current = current.parentElement;
    }
    return false;
  }

  // ==================== 样式工具 ====================

  function numberOrZero(value) {
    var n = Number(value);
    return isFinite(n) ? n : 0;
  }

  function normalizeRect(rect) {
    if (!rect) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    var left = numberOrZero(rect.left);
    var top = numberOrZero(rect.top);
    var width = (typeof rect.width === 'number' && isFinite(rect.width))
      ? rect.width
      : (typeof rect.right === 'number' && isFinite(rect.right) ? rect.right - left : 0);
    var height = (typeof rect.height === 'number' && isFinite(rect.height))
      ? rect.height
      : (typeof rect.bottom === 'number' && isFinite(rect.bottom) ? rect.bottom - top : 0);
    var right = (typeof rect.right === 'number' && isFinite(rect.right)) ? rect.right : left + width;
    var bottom = (typeof rect.bottom === 'number' && isFinite(rect.bottom)) ? rect.bottom : top + height;
    return { left: left, top: top, right: right, bottom: bottom, width: width, height: height };
  }

  function cloneRect(rect) {
    var r = normalizeRect(rect);
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  }

  function addScrollRect(rect, scroll) {
    var r = normalizeRect(rect);
    return {
      left: r.left + scroll.x,
      top: r.top + scroll.y,
      right: r.right + scroll.x,
      bottom: r.bottom + scroll.y,
      width: r.width,
      height: r.height
    };
  }

  function subScrollRect(rect, scroll) {
    var r = normalizeRect(rect);
    return {
      left: r.left - scroll.x,
      top: r.top - scroll.y,
      right: r.right - scroll.x,
      bottom: r.bottom - scroll.y,
      width: r.width,
      height: r.height
    };
  }

  function isTransparentColor(color) {
    if (color === null || color === undefined || color === '') return false;
    var value = String(color).trim().toLowerCase();
    if (value === 'transparent') return true;
    var fn = value.match(/^(?:rgba?|hsla?)\(([^)]+)\)$/);
    if (fn) {
      var parts = fn[1].split(/[\s,\/]+/);
      var cleaned = [];
      for (var i = 0; i < parts.length; i++) if (parts[i]) cleaned.push(parts[i]);
      if (cleaned.length >= 4) {
        var alpha = cleaned[3];
        if (parseFloat(alpha) === 0) return true;
      }
    }
    var hex8 = value.match(/^#[0-9a-f]{8}$/);
    if (hex8 && value.slice(7) === '00') return true;
    var hex4 = value.match(/^#[0-9a-f]{4}$/);
    if (hex4 && value.charAt(4) === '0') return true;
    return false;
  }

  function isClipHidden(clip) {
    if (!clip) return false;
    return /^rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\)$/i
      .test(String(clip).trim());
  }

  function isClipPathHidden(clipPath) {
    if (!clipPath) return false;
    return /inset\(\s*50%/i.test(String(clipPath));
  }

  function isSubtreeHiddenStyle(style) {
    if (!style) return false;
    if (style.display === 'none') return true;
    var visibility = style.visibility;
    if (visibility === 'hidden' || visibility === 'collapse') return true;
    var opacity = parseFloat(style.opacity);
    if (!isNaN(opacity) && opacity === 0) return true;
    return false;
  }

  /**
   * 元素级可见性（只作用于当前元素自身，不剪枝其子树）：
   * font-size < 1px / 透明文字色 / clip rect(0,0,0,0) / clip-path inset(50%) /
   * 微尺寸盒（<4px×<4px；display:contents 或含元素子节点时不做微盒判定）。
   */
  function isElementHiddenWith(el, style, getRect) {
    if (!style) return false;
    var fontSize = parseFloat(style.fontSize);
    if (!isNaN(fontSize) && fontSize < 1) return true;
    if (isTransparentColor(style.color)) return true;
    if (isClipHidden(style.clip)) return true;
    if (isClipPathHidden(style.clipPath)) return true;
    if (style.display !== 'contents' && !hasElementChildren(el)) {
      var rect = getRect(el);
      if (rect.width < 4 && rect.height < 4) return true;
    }
    return false;
  }

  // ==================== 上下文（每次构建/提取独立缓存） ====================

  function createContext(env, opts) {
    opts = opts || {};
    var styleCache = opts.cache ? new WeakMap() : null;
    var rectCache = opts.cache ? new WeakMap() : null;
    var ctx = {
      env: env,
      doc: env.doc,
      ariaIds: opts.ariaIds || new Set(),
      excludedRoots: opts.excludedRoots || null,
      hiddenLeafSet: opts.hiddenLeafSet || null,
      record: !!opts.record,
      siteHeaderFooterSet: opts.siteHeaderFooterSet || null,
      landmarkSubtree: opts.landmarkSubtree || null,
      excludedCache: new WeakMap(),
      blockDescCache: new WeakMap(),
      articleCache: new WeakMap(),
      siteHeaderFooterCache: new WeakMap(),
      anchorHeaderCache: new WeakMap(),
      summaryCache: new WeakMap(),
      navCache: new WeakMap()
    };
    ctx.getStyle = function (el) {
      if (!styleCache) return env.styleOf(el) || {};
      var style = styleCache.get(el);
      if (style === undefined) {
        style = env.styleOf(el) || {};
        styleCache.set(el, style);
      }
      return style;
    };
    ctx.getRect = function (el) {
      if (!rectCache) return normalizeRect(env.rectOf(el));
      var rect = rectCache.get(el);
      if (rect === undefined) {
        rect = normalizeRect(env.rectOf(el));
        rectCache.set(el, rect);
      }
      return rect;
    };
    return ctx;
  }

  // ==================== 排除规则（容量 / 语义 / 链接 / 样式） ====================

  function findSummaryDescendant(el) {
    var children = el.childNodes || [];
    var i;
    for (i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.nodeType === 1 && getTag(child) === 'SUMMARY') return child;
    }
    for (i = 0; i < children.length; i++) {
      var child2 = children[i];
      if (child2.nodeType !== 1) continue;
      var tag = getTag(child2);
      if (tag === 'DETAILS' || tag === 'TEMPLATE') continue;
      var found = findSummaryDescendant(child2);
      if (found) return found;
    }
    return null;
  }

  function firstSummaryOf(details, ctx) {
    var cached = ctx.summaryCache.get(details);
    if (cached !== undefined) return cached;
    var found = findSummaryDescendant(details);
    ctx.summaryCache.set(details, found);
    return found;
  }

  /** 折叠 <details> 中除第一个 summary 以外的内容全部视为排除 */
  function isInClosedDetailsNonSummary(el, ctx) {
    var node = el;
    while (node) {
      var parent = node.parentElement;
      if (!parent) break;
      node = parent;
      if (getTag(node) === 'DETAILS' && !hasAttr(node, 'open')) {
        var summary = firstSummaryOf(node, ctx);
        if (!summary || !isAncestorOrSelf(summary, el)) return true;
      }
    }
    return false;
  }

  function isInsideArticle(el, ctx) {
    var cached = ctx.articleCache.get(el);
    if (cached !== undefined) return cached;
    var result = false;
    var node = el.parentElement;
    while (node) {
      var tag = getTag(node);
      if (tag === 'ARTICLE' || getRole(node) === 'article') {
        result = true;
        break;
      }
      node = node.parentElement;
    }
    ctx.articleCache.set(el, result);
    return result;
  }

  function subtreeContainsNav(el, ctx) {
    var cached = ctx.navCache.get(el);
    if (cached !== undefined) return cached;
    var result = false;
    var children = el.childNodes || [];
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.nodeType !== 1) continue;
      var tag = getTag(child);
      if (tag === 'NAV' || getRole(child) === 'navigation') {
        result = true;
        break;
      }
      if (subtreeContainsNav(child, ctx)) {
        result = true;
        break;
      }
    }
    ctx.navCache.set(el, result);
    return result;
  }

  /**
   * 站点级 HEADER/FOOTER：不在 article/[role=article] 内，且
   * 自身 role ∈ banner/contentinfo/navigation 或子树含 nav/[role=navigation]。
   * 无 nav/无 role 的普通 <header> 不整棵排除。
   */
  function isSiteLevelHeaderFooter(el, ctx) {
    var tag = getTag(el);
    if (tag !== 'HEADER' && tag !== 'FOOTER') return false;
    if (ctx.siteHeaderFooterSet) return ctx.siteHeaderFooterSet.has(el);
    var cached = ctx.siteHeaderFooterCache.get(el);
    if (cached !== undefined) return cached;
    var result = false;
    if (!isInsideArticle(el, ctx)) {
      var role = getRole(el);
      if (role === 'banner' || role === 'contentinfo' || role === 'navigation') {
        result = true;
      } else if (subtreeContainsNav(el, ctx)) {
        result = true;
      }
    }
    ctx.siteHeaderFooterCache.set(el, result);
    return result;
  }

  /** <a href> 位于 header/footer 内且不在 article 内 => 站点导航链接 */
  function isAnchorInSiteHeaderFooter(el, ctx) {
    var cached = ctx.anchorHeaderCache.get(el);
    if (cached !== undefined) return cached;
    var result = false;
    var node = el.parentElement;
    while (node) {
      var tag = getTag(node);
      var role = getRole(node);
      if (tag === 'ARTICLE' || role === 'article') {
        result = false;
        break;
      }
      if (tag === 'HEADER' || tag === 'FOOTER') {
        result = !isInsideArticle(node, ctx);
        break;
      }
      node = node.parentElement;
    }
    ctx.anchorHeaderCache.set(el, result);
    return result;
  }

  function computeSubtreeExcluded(el, ctx) {
    // 折叠 details 内非 summary 内容
    if (isInClosedDetailsNonSummary(el, ctx)) return true;
    // 属性 / 类名 / 扩展 UI / 已翻译标记
    if (isForbiddenByAttributes(el)) return true;
    // O(1) 无障碍引用表
    var id = getId(el);
    if (id && ctx.ariaIds && ctx.ariaIds.has(id)) return true;
    var tag = getTag(el);
    // 代码块 / 脚本样式 / 媒体
    if (STRUCTURAL_EXCLUDED_TAGS[tag] || MEDIA_TAGS[tag]) return true;
    // 表单/控件
    if (CONTROL_TAGS[tag]) return true;
    if (hasContentEditable(el)) return true;
    var role = getRole(el);
    if (role && EXCLUDED_ROLES[role]) return true;
    // 界面区
    if (tag === 'NAV') return true;
    if (isSiteLevelHeaderFooter(el, ctx)) return true;
    if (tag === 'A' && hasAttr(el, 'href') && isAnchorInSiteHeaderFooter(el, ctx)) return true;
    // 计算样式整棵隐藏
    var style = ctx.getStyle(el);
    if (isSubtreeHiddenStyle(style)) return true;
    return false;
  }

  function isSubtreeExcluded(el, ctx) {
    if (!el || el.nodeType !== 1) return false;
    var cached = ctx.excludedCache.get(el);
    var result;
    if (cached !== undefined) {
      result = cached;
    } else {
      result = computeSubtreeExcluded(el, ctx);
      ctx.excludedCache.set(el, result);
    }
    if (result && ctx.record && ctx.excludedRoots) ctx.excludedRoots.add(el);
    return result;
  }

  function hasExcludedAncestor(el, ctx) {
    var node = el.parentElement;
    while (node) {
      if (node.nodeType === 1 && isSubtreeExcluded(node, ctx)) return true;
      node = node.parentElement;
    }
    return false;
  }

  // ==================== 文本提取（extractText 核心） ====================

  function placeholderFor(index) {
    if (CodeFragmentsRef && typeof CodeFragmentsRef.placeholder === 'function') {
      return CodeFragmentsRef.placeholder(index);
    }
    return '[[c' + index + ']]';
  }

  function collectRawText(el) {
    var out = '';
    var children = el.childNodes || [];
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.nodeType === 3) {
        out += child.nodeValue || '';
      } else if (child.nodeType === 1) {
        out += collectRawText(child);
      }
    }
    return out;
  }

  function emptyExtractResult() {
    return { text: '', codeFragments: [], naturalLetters: 0, translatable: false };
  }

  function buildExtractResult(state) {
    var text = state.text.trim();
    var stripped = text.replace(/\[\[c\d+\]\]/g, ' ');
    var match = stripped.match(/\p{L}/gu);
    var naturalLetters = match ? match.length : 0;
    return {
      text: text,
      codeFragments: state.fragments,
      naturalLetters: naturalLetters,
      translatable: text.length >= MIN_TEXT_LENGTH && naturalLetters >= MIN_NATURAL_LETTERS
    };
  }

  function noteHiddenLeaf(el, ctx) {
    if (ctx.record && ctx.hiddenLeafSet) ctx.hiddenLeafSet.add(el);
  }

  function walkExtractElement(el, ctx, state) {
    if (!el || el.nodeType !== 1) return;
    if (isSubtreeExcluded(el, ctx)) return;
    var tag = getTag(el);
    // 折叠 details：只提取第一个 summary 子树
    if (tag === 'DETAILS' && !hasAttr(el, 'open')) {
      var summary = firstSummaryOf(el, ctx);
      if (summary) walkExtractElement(summary, ctx, state);
      return;
    }
    var style = ctx.getStyle(el);
    var hiddenHere = isElementHiddenWith(el, style, ctx.getRect);
    if (tag === 'CODE') {
      if (hiddenHere) {
        // 元素级隐藏：跳过自身占位符，但仍下钻子元素
        if (!hasElementChildren(el)) noteHiddenLeaf(el, ctx);
        var codeChildren = el.childNodes || [];
        for (var ci = 0; ci < codeChildren.length; ci++) {
          if (codeChildren[ci].nodeType === 1) walkExtractElement(codeChildren[ci], ctx, state);
        }
        return;
      }
      var codeText = collectRawText(el);
      state.fragments.push(codeText);
      state.text += placeholderFor(state.fragments.length - 1);
      return;
    }
    if (hiddenHere && !hasElementChildren(el)) noteHiddenLeaf(el, ctx);
    var children = el.childNodes || [];
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.nodeType === 3) {
        if (!hiddenHere) state.text += child.nodeValue || '';
      } else if (child.nodeType === 1) {
        walkExtractElement(child, ctx, state);
      }
    }
  }

  function extractElementText(el, ctx) {
    if (!el || el.nodeType !== 1) return emptyExtractResult();
    if (isSubtreeExcluded(el, ctx)) return emptyExtractResult();
    if (hasExcludedAncestor(el, ctx)) return emptyExtractResult();
    var state = { text: '', fragments: [] };
    walkExtractElement(el, ctx, state);
    return buildExtractResult(state);
  }

  // ==================== 语义块遍历辅助 ====================

  function hasDirectNonEmptyText(el) {
    var children = el.childNodes || [];
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.nodeType === 3 && /\S/.test(String(child.nodeValue || ''))) return true;
    }
    return false;
  }

  function allElementChildrenInline(el, ctx) {
    var children = el.childNodes || [];
    var hasElement = false;
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.nodeType !== 1) continue;
      if (isSubtreeExcluded(child, ctx)) continue;
      hasElement = true;
      if (!INLINE_TAGS[getTag(child)]) return false;
    }
    return hasElement;
  }

  /**
   * 后代是否存在块级元素：
   *  - 显式原子语义块标签
   *  - 任一 DIV/SECTION/ARTICLE/ASIDE（叶子或容器都算块级）
   * 跳过被整棵排除的子树（如 pre / button / tooltip / 隐藏子树）
   */
  function hasBlockLevelDescendant(el, ctx) {
    var cached = ctx.blockDescCache.get(el);
    if (cached !== undefined) return cached;
    var result = false;
    var children = el.childNodes || [];
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      if (child.nodeType !== 1) continue;
      if (isSubtreeExcluded(child, ctx)) continue;
      var tag = getTag(child);
      if (EXPLICIT_BLOCKS[tag] || IMPLICIT_BLOCK_TAGS[tag]) {
        result = true;
        break;
      }
      if (hasBlockLevelDescendant(child, ctx)) {
        result = true;
        break;
      }
    }
    ctx.blockDescCache.set(el, result);
    return result;
  }

  function isElementLevelHidden(el, ctx) {
    return isElementHiddenWith(el, ctx.getStyle(el), ctx.getRect);
  }

  function sameBlockArray(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  // ==================== 索引快照构建辅助 ====================

  function scanAriaIds(root) {
    var ids = new Set();
    if (!root) return ids;
    function addRefs(value) {
      if (value === null || value === undefined) return;
      var parts = String(value).trim().split(/\s+/);
      for (var i = 0; i < parts.length; i++) {
        if (parts[i]) ids.add(parts[i]);
      }
    }
    function visit(el) {
      if (!el || el.nodeType !== 1) return;
      if (isAriaReferenceSource(el)) {
        addRefs(getAttr(el, 'aria-labelledby'));
        addRefs(getAttr(el, 'aria-describedby'));
      }
      var children = el.childNodes || [];
      for (var i = 0; i < children.length; i++) {
        if (children[i].nodeType === 1) visit(children[i]);
      }
    }
    visit(root);
    return ids;
  }

  function hasArticleAncestor(el) {
    var node = el.parentElement;
    while (node) {
      var tag = getTag(node);
      if (tag === 'ARTICLE' || getRole(node) === 'article') return true;
      node = node.parentElement;
    }
    return false;
  }

  /**
   * 一次遍历标记：
   *  - siteHeaderFooter：站点级 HEADER/FOOTER
   *  - landmarkSubtree：自身是 landmark 或子树后代含 landmark 的元素
   *    （容器外壳排除用；普通无 nav/无 role 的 header/footer 不算 landmark）
   */
  function analyzeTree(root) {
    var siteHeaderFooter = new WeakSet();
    var landmarkSubtree = new WeakSet();
    if (!root || root.nodeType !== 1) {
      return { siteHeaderFooter: siteHeaderFooter, landmarkSubtree: landmarkSubtree };
    }
    function visit(el, insideArticleAncestors) {
      var tag = getTag(el);
      var role = getRole(el);
      var selfInArticle = insideArticleAncestors || tag === 'ARTICLE' || role === 'article';
      var childHasNav = false;
      var childHasLandmark = false;
      var children = el.childNodes || [];
      for (var i = 0; i < children.length; i++) {
        var child = children[i];
        if (child.nodeType !== 1) continue;
        var result = visit(child, selfInArticle);
        if (result.hasNav) childHasNav = true;
        if (result.hasLandmark) childHasLandmark = true;
      }
      var isSiteHF = (tag === 'HEADER' || tag === 'FOOTER') &&
        !insideArticleAncestors &&
        (role === 'banner' || role === 'contentinfo' || role === 'navigation' || childHasNav);
      if (isSiteHF) siteHeaderFooter.add(el);
      // 容器外壳 landmark：nav / interface roles / 站点级 header/footer /
      // main 与 [role=main]（main 本身不参与内容排除，只用于阻止祖先容器升级）
      var isLandmark = tag === 'NAV' || tag === 'MAIN' || role === 'main' ||
        !!LANDMARK_ROLES[role] || isSiteHF;
      var hasLandmark = isLandmark || childHasLandmark;
      if (hasLandmark) landmarkSubtree.add(el);
      var hasNav = tag === 'NAV' || role === 'navigation' || childHasNav;
      return { hasNav: hasNav, hasLandmark: hasLandmark };
    }
    visit(root, hasArticleAncestor(root));
    return { siteHeaderFooter: siteHeaderFooter, landmarkSubtree: landmarkSubtree };
  }

  function makePrefixMax(list) {
    var out = new Array(list.length);
    var max = -Infinity;
    for (var i = 0; i < list.length; i++) {
      var bottom = list[i].rect.bottom;
      if (bottom > max) max = bottom;
      out[i] = max;
    }
    return out;
  }

  function buildIndices(snap) {
    var normal = [];
    var fixed = [];
    var blocks = snap.blocks;
    for (var i = 0; i < blocks.length; i++) {
      if (blocks[i].fixedAnchored) fixed.push(blocks[i]);
      else normal.push(blocks[i]);
    }
    normal.sort(function (a, b) {
      return (a.rect.top - b.rect.top) || (a.order - b.order);
    });
    fixed.sort(function (a, b) {
      return (a.rect.top - b.rect.top) || (a.order - b.order);
    });
    snap.docSorted = normal;
    snap.docPrefixMaxBottom = makePrefixMax(normal);
    snap.fixedSorted = fixed;
    snap.fixedPrefixMaxBottom = makePrefixMax(fixed);
  }

  function queryTolerance(sorted, prefixMaxBottom, qx, qy, tolerance) {
    var length = sorted.length;
    if (!length) return null;
    var limit = qy + tolerance;
    var lo = 0;
    var hi = length - 1;
    var idx = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (sorted[mid].rect.top <= limit) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (idx < 0) return null;
    var lower = qy - tolerance;
    var best = null;
    var bestDy = Infinity;
    for (var j = idx; j >= 0; j--) {
      if (prefixMaxBottom[j] < lower) break;
      var block = sorted[j];
      if (block.element.isConnected === false) continue;
      if (hasAttr(block.element, 'data-ai-translated')) continue;
      var rect = block.rect;
      if (qx < rect.left || qx > rect.right) continue;
      var dy;
      if (qy < rect.top) dy = rect.top - qy;
      else if (qy > rect.bottom) dy = qy - rect.bottom;
      else dy = 0;
      if (dy > tolerance) continue;
      if (dy < bestDy || (dy === bestDy && best && block.order < best.order)) {
        best = block;
        bestDy = dy;
      }
    }
    if (!best) return null;
    return { block: best, dy: bestDy };
  }

  function insideExpandedRect(x, y, rect, margin) {
    return x >= rect.left - margin && x <= rect.right + margin &&
      y >= rect.top - margin && y <= rect.bottom + margin;
  }

  function containerHasElement(blocks, element) {
    for (var i = 0; i < blocks.length; i++) {
      if (blocks[i].element === element) return true;
    }
    return false;
  }

  // ==================== 默认适配器（只在 createPickerEngine 调用时读取全局） ====================

  function resolveDefaultDoc() {
    if (typeof globalThis !== 'undefined' && globalThis.document) return globalThis.document;
    if (typeof document !== 'undefined') return document;
    return null;
  }

  function defaultStyleOf(el) {
    if (typeof globalThis !== 'undefined' && typeof globalThis.getComputedStyle === 'function') {
      return globalThis.getComputedStyle(el);
    }
    return {};
  }

  function defaultRectOf(el) {
    if (el && typeof el.getBoundingClientRect === 'function') {
      return el.getBoundingClientRect();
    }
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }

  function defaultViewport() {
    if (typeof globalThis !== 'undefined') {
      return {
        width: numberOrZero(globalThis.innerWidth),
        height: numberOrZero(globalThis.innerHeight)
      };
    }
    return { width: 0, height: 0 };
  }

  function defaultScroll() {
    if (typeof globalThis !== 'undefined') {
      return {
        x: numberOrZero(globalThis.scrollX !== undefined ? globalThis.scrollX : globalThis.pageXOffset),
        y: numberOrZero(globalThis.scrollY !== undefined ? globalThis.scrollY : globalThis.pageYOffset)
      };
    }
    return { x: 0, y: 0 };
  }

  function makeDefaultHitTest(doc) {
    return function (x, y) {
      if (doc && typeof doc.elementFromPoint === 'function') {
        return doc.elementFromPoint(x, y);
      }
      return null;
    };
  }

  // ==================== 工厂 ====================

  function createPickerEngine(options) {
    options = options || {};
    var doc = options.doc || resolveDefaultDoc();
    var env = {
      doc: doc,
      styleOf: typeof options.styleOf === 'function' ? options.styleOf : defaultStyleOf,
      rectOf: typeof options.rectOf === 'function' ? options.rectOf : defaultRectOf,
      hitTest: typeof options.hitTest === 'function' ? options.hitTest : makeDefaultHitTest(doc),
      viewport: typeof options.viewport === 'function' ? options.viewport : defaultViewport,
      scroll: typeof options.scroll === 'function' ? options.scroll : defaultScroll
    };

    var snapshot = null;
    var ariaIds = null;

    function getScroll() {
      var sc = env.scroll() || {};
      return { x: numberOrZero(sc.x), y: numberOrZero(sc.y) };
    }

    // ---------- 选区构造 ----------

    function makeBlockSelection(block, scrollNow) {
      var viewRect;
      if (block.fixedAnchored) {
        viewRect = cloneRect(block.rect);
      } else {
        viewRect = subScrollRect(block.rect, scrollNow);
      }
      var docRect = addScrollRect(viewRect, scrollNow);
      var selection = {
        kind: 'block',
        element: block.element,
        anchorBlock: block.element,
        blocks: [block.element],
        level: 0,
        rect: viewRect,
        docRect: docRect,
        canExpand: block.containers.length > 0,
        canShrink: false
      };
      if (snapshot) selectionSnapshots.set(selection, snapshot);
      return selection;
    }

    function selectionViewportRect(selection, scrollNow) {
      if (selection && selection.fixedAnchored) {
        return normalizeRect(selection.rect);
      }
      if (selection && selection.docRect) {
        return subScrollRect(selection.docRect, scrollNow);
      }
      return normalizeRect(selection && selection.rect);
    }

    function regionViewportRect(region, scrollNow) {
      if (!region) return null;
      if (region.fixedAnchored) return cloneRect(region.rect);
      return subScrollRect(region.rect, scrollNow);
    }

    /**
     * 按“区域（可升级容器）”构造选区：鼠标落在容器自身/内边距/行间空白时，
     * 命中其所在容器并整块批量翻译（block 级别仍是默认精确命中）。
     */
    function makeContainerSelection(region, scrollNow, anchorElement) {
      if (!region || !snapshot) return null;
      var snap = snapshot;
      var list = region.blocks;
      if (!list || !list.length) return null;
      var block = null;
      if (anchorElement) {
        var candidate = snap.blockMap.get(anchorElement);
        if (candidate && containerHasElement(list, anchorElement)) block = candidate;
      }
      if (!block) {
        for (var i = 0; i < list.length; i++) {
          var candidateBlock = snap.blockMap.get(list[i].element);
          if (candidateBlock && candidateBlock.containers.indexOf(region.element) !== -1) {
            block = candidateBlock;
            break;
          }
        }
      }
      if (!block) return null;
      var level = block.containers.indexOf(region.element) + 1;
      if (level <= 0) return null;
      var viewRect = regionViewportRect(region, scrollNow);
      if (!viewRect) return null;
      var docRect = addScrollRect(viewRect, scrollNow);
      var selection = {
        kind: 'container',
        element: region.element,
        anchorBlock: block.element,
        blocks: list.map(function (b) { return b.element; }),
        level: level,
        rect: viewRect,
        docRect: docRect,
        fixedAnchored: !!region.fixedAnchored,
        canExpand: level < block.containers.length,
        canShrink: level > 0
      };
      selectionSnapshots.set(selection, snap);
      return selection;
    }

    function refreshContainerSelection(oldSelection, scrollNow) {
      if (!snapshot) return null;
      var block = snapshot.blockMap.get(oldSelection.anchorBlock);
      if (!block) return null;
      var level = oldSelection.level;
      var container = block.containers[level - 1];
      if (!container) return null;
      var blocks = snapshot.containerBlocksMap.get(container);
      if (!blocks) return null;
      var region = snapshot.containerRegionMap && snapshot.containerRegionMap.get(container);
      var viewRect = region ? regionViewportRect(region, scrollNow) : null;
      if (!viewRect) {
        var fallbackRect = oldSelection.fixedAnchored
          ? normalizeRect(oldSelection.rect)
          : (oldSelection.docRect
            ? subScrollRect(oldSelection.docRect, scrollNow)
            : normalizeRect(oldSelection.rect));
        viewRect = fallbackRect;
      }
      var docRect = addScrollRect(viewRect, scrollNow);
      var selection = {
        kind: 'container',
        element: container,
        anchorBlock: block.element,
        blocks: blocks.map(function (b) { return b.element; }),
        level: level,
        rect: viewRect,
        docRect: docRect,
        fixedAnchored: region ? !!region.fixedAnchored : !!oldSelection.fixedAnchored,
        canExpand: level < block.containers.length,
        canShrink: level > 0
      };
      selectionSnapshots.set(selection, snapshot);
      return selection;
    }

    function isWithinRoot(node, root) {
      if (!root) return false;
      var current = node;
      while (current) {
        if (current === root) return true;
        current = current.parentElement;
      }
      return false;
    }

    function isForbiddenSelf(node, snap) {
      var tag = getTag(node);
      if (MEDIA_TAGS[tag] || STRUCTURAL_EXCLUDED_TAGS[tag]) return true;
      if (CONTROL_TAGS[tag]) return true;
      if (tag === 'NAV') return true;
      if (isForbiddenByAttributes(node)) return true;
      if (hasContentEditable(node)) return true;
      var role = getRole(node);
      if (role && EXCLUDED_ROLES[role]) return true;
      if (snap.siteHeaderFooterSet && snap.siteHeaderFooterSet.has(node)) return true;
      var id = getId(node);
      if (id && snap.ariaIds && snap.ariaIds.has(id)) return true;
      if (snap.hiddenLeafSet.has(node)) return true;
      return false;
    }

    // ---------- collectBlocks ----------

    function collectBlocks(root, collectOptions) {
      // collectOptions 目前无已识别键，忽略
      var docBody = doc && doc.body ? doc.body : null;
      if (!root) root = docBody;
      if (!root || root.nodeType !== 1) {
        ariaIds = scanAriaIds(docBody || root);
        snapshot = null;
        return [];
      }
      // aria 引用表始终扫描 doc.body 全树（引用目标可能位于 root 之外）
      var scanRoot = docBody || root;

      // 1) aria-labelledby/describedby 引用 id 表（每次重建）
      ariaIds = scanAriaIds(scanRoot);
      // 2) landmark / 站点级 header/footer 标记
      var analysis = analyzeTree(scanRoot);
      var scrollNow = getScroll();

      var excludedRoots = new WeakSet();
      var hiddenLeafSet = new WeakSet();
      var ctx = createContext(env, {
        ariaIds: ariaIds,
        excludedRoots: excludedRoots,
        hiddenLeafSet: hiddenLeafSet,
        record: true,
        siteHeaderFooterSet: analysis.siteHeaderFooter,
        landmarkSubtree: analysis.landmarkSubtree,
        cache: true
      });

      var blocks = [];
      var records = [];
      var blockMap = new WeakMap();
      var ancestorStack = [];
      var order = 0;

      function walkChildren(el, fixed, suppressedSpan) {
        ancestorStack.push(el);
        var children = el.childNodes || [];
        for (var i = 0; i < children.length; i++) {
          var child = children[i];
          if (child.nodeType === 1) walk(child, fixed, suppressedSpan);
        }
        ancestorStack.pop();
      }

      function emitBlock(el, kind, fixed) {
        var extracted = extractElementText(el, ctx);
        if (!extracted.translatable) {
          excludedRoots.add(el);
          return;
        }
        var rawRect = ctx.getRect(el);
        var storedRect = fixed ? cloneRect(rawRect) : addScrollRect(rawRect, scrollNow);
        var block = {
          element: el,
          kind: kind,
          order: order++,
          text: extracted.text,
          codeFragments: extracted.codeFragments,
          naturalLetters: extracted.naturalLetters,
          translatable: true,
          rect: storedRect,
          fixedAnchored: !!fixed,
          containers: []
        };
        blocks.push(block);
        records.push({ block: block, ancestors: ancestorStack.slice() });
        blockMap.set(el, block);
      }

      function walk(el, parentFixed, suppressedSpan) {
        if (!el || el.nodeType !== 1) return;
        if (isSubtreeExcluded(el, ctx)) return;
        var tag = getTag(el);
        var style = ctx.getStyle(el);
        var fixed = parentFixed || style.position === 'fixed';

        if (EXPLICIT_BLOCKS[tag]) {
          if (!hasBlockLevelDescendant(el, ctx)) {
            if (!isElementLevelHidden(el, ctx)) {
              emitBlock(el, 'explicit', fixed);
              return;
            }
            if (!hasElementChildren(el)) noteHiddenLeaf(el, ctx);
            walkChildren(el, fixed, suppressedSpan);
            return;
          }
          // 内部含子块（如 LI > P）：自身退居容器，遗留的行内 SPAN 不独立成块
          var explicitHidden = isElementLevelHidden(el, ctx);
          walkChildren(el, fixed, suppressedSpan || !explicitHidden);
          return;
        }

        if (IMPLICIT_LEAF_TAGS[tag]) {
          if (!hasBlockLevelDescendant(el, ctx) &&
              (hasDirectNonEmptyText(el) || allElementChildrenInline(el, ctx))) {
            if (!isElementLevelHidden(el, ctx)) {
              if (tag === 'SPAN' && suppressedSpan) {
                walkChildren(el, fixed, true);
                return;
              }
              emitBlock(el, 'implicit', fixed);
              return;
            }
            if (!hasElementChildren(el)) noteHiddenLeaf(el, ctx);
            walkChildren(el, fixed, suppressedSpan);
            return;
          }
          // 含块级后代或非叶子资格：布局容器（DIV/SECTION/ARTICLE/ASIDE）本身不是
          // 文本块，不额外抑制其子级 SPAN；仅继承显式文本块祖先（如 LI > P）的抑制
          walkChildren(el, fixed, suppressedSpan);
          return;
        }

        // BLOCK_TAGS 结构容器与其余行内标签：只下钻
        walkChildren(el, fixed, suppressedSpan);
      }

      // root 自身之外的祖先是否 fixed 上下文
      function hasFixedAncestor(el) {
        var node = el.parentElement;
        while (node) {
          if (node.nodeType === 1) {
            var style = ctx.getStyle(node);
            if (style.position === 'fixed') return true;
          }
          node = node.parentElement;
        }
        return false;
      }

      walk(root, hasFixedAncestor(root), false);

      // 3) 三级：可升级分组容器
      var rawContainers = new Map();
      for (var i = 0; i < records.length; i++) {
        var rec = records[i];
        for (var j = rec.ancestors.length - 1; j >= 0; j--) {
          var ancestor = rec.ancestors[j];
          var list = rawContainers.get(ancestor);
          if (!list) {
            list = [];
            rawContainers.set(ancestor, list);
          }
          list.push(rec.block);
        }
      }
      var containerBlocksMap = new Map();
      rawContainers.forEach(function (list, container) {
        var tag = getTag(container);
        var role = getRole(container);
        if (!ALLOWED_CONTAINER_TAGS[tag]) return;
        if (analysis.landmarkSubtree.has(container)) return;
        if (role === 'main') return;
        var isContentRoot = tag === 'ARTICLE' || role === 'article';
        var maxBlocks = isContentRoot ? MAX_CONTENT_ROOT_BLOCKS : MAX_CONTAINER_BLOCKS;
        if (list.length < 2 || list.length > maxBlocks) return;
        containerBlocksMap.set(container, list);
      });
      for (var r = 0; r < records.length; r++) {
        var blockRec = records[r];
        var chain = [];
        for (var k = blockRec.ancestors.length - 1; k >= 0; k--) {
          var anc = blockRec.ancestors[k];
          var containerList = containerBlocksMap.get(anc);
          if (!containerList) continue;
          if (chain.length) {
            var last = chain[chain.length - 1];
            if (sameBlockArray(containerBlocksMap.get(last), containerList)) {
              chain[chain.length - 1] = anc;
              continue;
            }
          }
          chain.push(anc);
        }
        blockRec.block.containers = chain;
      }

      // 4) 区域容器（命中空白/内边距时归属的选区）：只保留容器链上真正生效的容器，
      // 同块集去重后不在任何块容器链上的等价内层容器交给外层容器代表。
      var chainContainers = new Set();
      for (var q = 0; q < records.length; q++) {
        var chainList = records[q].block.containers;
        for (var q2 = 0; q2 < chainList.length; q2++) chainContainers.add(chainList[q2]);
      }
      var containers = [];
      var containerRegionMap = new Map();
      containerBlocksMap.forEach(function (list, element) {
        if (!chainContainers.has(element)) return;
        var style = ctx.getStyle(element);
        var fixed = style.position === 'fixed' || hasFixedAncestor(element);
        var rawRect = ctx.getRect(element);
        var region = {
          element: element,
          blocks: list,
          rect: fixed ? cloneRect(rawRect) : addScrollRect(rawRect, scrollNow),
          fixedAnchored: !!fixed
        };
        containers.push(region);
        containerRegionMap.set(element, region);
      });

      var snap = {
        root: root,
        blocks: blocks,
        blockMap: blockMap,
        containerBlocksMap: containerBlocksMap,
        containerRegionMap: containerRegionMap,
        containers: containers,
        excludedRoots: excludedRoots,
        hiddenLeafSet: hiddenLeafSet,
        ariaIds: ariaIds,
        siteHeaderFooterSet: analysis.siteHeaderFooter,
        landmarkSubtree: analysis.landmarkSubtree,
        docSorted: [],
        docPrefixMaxBottom: [],
        fixedSorted: [],
        fixedPrefixMaxBottom: []
      };
      buildIndices(snap);
      snapshot = snap;
      return blocks.slice();
    }

    // ---------- getBlocks ----------

    function getBlocks() {
      if (!snapshot) return [];
      return snapshot.blocks.map(function (block) {
        return {
          element: block.element,
          kind: block.kind,
          order: block.order,
          text: block.text,
          codeFragments: block.codeFragments.slice(),
          naturalLetters: block.naturalLetters,
          translatable: block.translatable,
          rect: cloneRect(block.rect),
          fixedAnchored: block.fixedAnchored,
          containers: block.containers.slice()
        };
      });
    }

    // ---------- extractText ----------

    function extractText(element, extractOptions) {
      // extractOptions 目前无已识别键，忽略
      if (!element || element.nodeType !== 1) return emptyExtractResult();
      if (ariaIds === null) {
        var scanRoot = (doc && doc.body) || element;
        ariaIds = scanAriaIds(scanRoot);
      }
      var ctx = createContext(env, {
        ariaIds: ariaIds,
        record: false,
        cache: false,
        siteHeaderFooterSet: null,
        landmarkSubtree: null
      });
      return extractElementText(element, ctx);
    }

    // ---------- pickAtPoint ----------

    function pickAtPoint(x, y, pickOptions) {
      pickOptions = pickOptions || {};
      if (!snapshot) collectBlocks(doc && doc.body);
      if (!snapshot) return null;
      var snap = snapshot;
      var scrollNow = getScroll();

      // 1) 真实顶层命中
      var hit = env.hitTest(x, y);
      if (!hit) return null;
      if (hit.nodeType === 3) hit = hit.parentElement;
      if (!hit || hit.nodeType !== 1) return null;
      if (!isWithinRoot(hit, snap.root)) return null;

      // 2) 禁区判定（先于一切区域命中）
      var node = hit;
      while (node && node !== doc.body) {
        if (snap.excludedRoots.has(node)) return null;
        if (snap.hiddenLeafSet.has(node)) return null;
        if (isForbiddenSelf(node, snap)) return null;
        node = node.parentElement;
      }

      // 3) 直接祖先归属查找：指针落在原子文本块上 → 精准框该块
      node = hit;
      var directBlock = null;
      var sawStandaloneLink = false;
      while (node && node !== doc.body) {
        var found = snap.blockMap.get(node);
        if (found) {
          directBlock = found;
          break;
        }
        if (getTag(node) === 'A' && hasAttr(node, 'href')) sawStandaloneLink = true;
        node = node.parentElement;
      }

      if (directBlock) {
        return makeBlockSelection(directBlock, scrollNow);
      }
      if (sawStandaloneLink) return null;

      // 4) 空白/内边距/行间归属区域：指针没落在原子块上时，按 DOM 归属命中最近的容器选区
      // （指针在哪就框哪：段落文字 → 单段；段落间空白/内边距 → 所在容器/整篇 article；
      //  页面空白/容器外 → 继续走 8px 容差或返回 null）
      node = hit;
      while (node && node !== doc.body) {
        var region = snap.containerRegionMap && snap.containerRegionMap.get(node);
        if (region) {
          var regionSelection = makeContainerSelection(region, scrollNow, null);
          if (regionSelection) return regionSelection;
        }
        node = node.parentElement;
      }

      // 6) 8px 垂直容差（绝不跨区吸附）
      var docX = x + scrollNow.x;
      var docY = y + scrollNow.y;
      var normalHit = queryTolerance(snap.docSorted, snap.docPrefixMaxBottom, docX, docY, EDGE_TOLERANCE_PX);
      var fixedHit = queryTolerance(snap.fixedSorted, snap.fixedPrefixMaxBottom, x, y, EDGE_TOLERANCE_PX);
      var best = null;
      if (!normalHit) {
        best = fixedHit ? fixedHit.block : null;
      } else if (!fixedHit) {
        best = normalHit.block;
      } else if (normalHit.dy < fixedHit.dy) {
        best = normalHit.block;
      } else if (fixedHit.dy < normalHit.dy) {
        best = fixedHit.block;
      } else {
        best = normalHit.block.order <= fixedHit.block.order ? normalHit.block : fixedHit.block;
      }
      if (!best) return null;
      return makeBlockSelection(best, scrollNow);
    }

    // ---------- isSelectionValid ----------

    function isSelectionValid(selection) {
      if (!selection || typeof selection !== 'object') return false;
      if (!snapshot) return false;
      var snap = snapshot;
      if (selectionSnapshots.has(selection) && selectionSnapshots.get(selection) !== snap) return false;
      var anchor = selection.anchorBlock;
      if (!anchor) return false;
      var block = snap.blockMap.get(anchor);
      if (!block) return false;
      if (anchor.isConnected === false) return false;
      if (hasAttr(anchor, 'data-ai-translated')) return false;

      if (selection.kind === 'block') {
        if (selection.level !== 0) return false;
        if (selection.element !== anchor) return false;
        if (!Array.isArray(selection.blocks) || selection.blocks.length !== 1 ||
            selection.blocks[0] !== anchor) return false;
        return true;
      }
      if (selection.kind === 'container') {
        var level = selection.level;
        if (typeof level !== 'number' || level < 1 || Math.floor(level) !== level) return false;
        var chain = block.containers;
        if (level > chain.length) return false;
        var container = chain[level - 1];
        if (!container || container.isConnected === false) return false;
        if (selection.element !== container) return false;
        var blocks = snap.containerBlocksMap.get(container);
        if (!blocks) return false;
        if (!Array.isArray(selection.blocks) || selection.blocks.length !== blocks.length) return false;
        for (var i = 0; i < blocks.length; i++) {
          var blockEl = blocks[i].element;
          if (selection.blocks[i] !== blockEl) return false;
          if (!snap.blockMap.has(blockEl)) return false;
          if (blockEl.isConnected === false) return false;
          if (hasAttr(blockEl, 'data-ai-translated')) return false;
        }
        return true;
      }
      return false;
    }

    // ---------- expandSelection ----------

    function expandSelection(selection, delta) {
      if (!selection || !isSelectionValid(selection)) return null;
      var snap = snapshot;
      var block = snap.blockMap.get(selection.anchorBlock);
      var chain = block.containers;
      var step;
      if (delta === 'expand') step = 1;
      else if (delta === 'shrink') step = -1;
      else if (typeof delta === 'number' && !isNaN(delta)) step = delta;
      else step = 0;

      var currentLevel = selection.level || 0;
      var nextLevel = currentLevel + step;
      if (nextLevel < 0) nextLevel = 0;
      if (nextLevel > chain.length) nextLevel = chain.length;
      var scrollNow = getScroll();

      if (nextLevel === currentLevel) {
        // 幂等返回等价 Selection（不额外测量容器矩形）
        if (nextLevel === 0 || selection.kind === 'block') {
          return makeBlockSelection(block, scrollNow);
        }
        var sameContainer = chain[nextLevel - 1];
        var sameBlocks = snap.containerBlocksMap.get(sameContainer);
        if (!sameBlocks) return null;
        var sameSelection = {
          kind: 'container',
          element: sameContainer,
          anchorBlock: block.element,
          blocks: sameBlocks.map(function (b) { return b.element; }),
          level: nextLevel,
          rect: cloneRect(normalizeRect(selection.rect)),
          docRect: cloneRect(normalizeRect(selection.docRect || selection.rect)),
          canExpand: nextLevel < chain.length,
          canShrink: nextLevel > 0
        };
        selectionSnapshots.set(sameSelection, snap);
        return sameSelection;
      }

      if (nextLevel === 0) return makeBlockSelection(block, scrollNow);

      var container = chain[nextLevel - 1];
      var containerBlocks = snap.containerBlocksMap.get(container);
      if (!containerBlocks) return null;
      var rawRect = normalizeRect(env.rectOf(container));
      var docRect = addScrollRect(rawRect, scrollNow);
      var selectionResult = {
        kind: 'container',
        element: container,
        anchorBlock: block.element,
        blocks: containerBlocks.map(function (b) { return b.element; }),
        level: nextLevel,
        rect: rawRect,
        docRect: docRect,
        canExpand: nextLevel < chain.length,
        canShrink: nextLevel > 0
      };
      selectionSnapshots.set(selectionResult, snap);
      return selectionResult;
    }

    // ---------- refreshRects ----------

    function refreshRects() {
      if (!snapshot) return;
      var snap = snapshot;
      var scrollNow = getScroll();
      var fixedCache = new WeakMap();
      function computeFixed(el) {
        if (!el || el.nodeType !== 1) return false;
        var cached = fixedCache.get(el);
        if (cached !== undefined) return cached;
        var style = env.styleOf(el) || {};
        var result = style.position === 'fixed' || computeFixed(el.parentElement);
        fixedCache.set(el, result);
        return result;
      }
      for (var i = 0; i < snap.blocks.length; i++) {
        var block = snap.blocks[i];
        var el = block.element;
        if (!el || el.isConnected === false) continue;
        var fixed = computeFixed(el);
        var rawRect = normalizeRect(env.rectOf(el));
        block.fixedAnchored = fixed;
        block.rect = fixed ? rawRect : addScrollRect(rawRect, scrollNow);
      }
      var containers = snap.containers || [];
      for (var c = 0; c < containers.length; c++) {
        var region = containers[c];
        var regionEl = region.element;
        if (!regionEl || regionEl.isConnected === false) continue;
        var regionFixed = computeFixed(regionEl);
        var regionRaw = normalizeRect(env.rectOf(regionEl));
        region.fixedAnchored = regionFixed;
        region.rect = regionFixed ? regionRaw : addScrollRect(regionRaw, scrollNow);
      }
      buildIndices(snap);
    }

    // ---------- invalidate ----------

    function invalidate() {
      snapshot = null;
      ariaIds = null;
    }

    return {
      collectBlocks: collectBlocks,
      getBlocks: getBlocks,
      pickAtPoint: pickAtPoint,
      expandSelection: expandSelection,
      extractText: extractText,
      refreshRects: refreshRects,
      isSelectionValid: isSelectionValid,
      invalidate: invalidate
    };
  }

  return {
    MAX_CONTAINER_BLOCKS: MAX_CONTAINER_BLOCKS,
    MAX_CONTENT_ROOT_BLOCKS: MAX_CONTENT_ROOT_BLOCKS,
    EDGE_TOLERANCE_PX: EDGE_TOLERANCE_PX,
    MIN_NATURAL_LETTERS: MIN_NATURAL_LETTERS,
    MIN_TEXT_LENGTH: MIN_TEXT_LENGTH,
    CONTAINER_KEEP_MARGIN_PX: CONTAINER_KEEP_MARGIN_PX,
    createPickerEngine: createPickerEngine
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { PickerEngine: PickerEngine };
}
