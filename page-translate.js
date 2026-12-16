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
  var activeMenu = null;   // { el, closeHandler }：菜单唯一出口 hideFabMenu() 的状态

  // ==================== UI 主题（'candy' | 'glass'） ====================
  // 由 init() 的 loadConfig 赋值；storage 变化时 syncTheme 更新已存在元素
  var uiTheme = 'candy';

  function normalizeTheme(theme) {
    return theme === 'glass' ? 'glass' : 'candy';
  }

  /** 给自建元素打主题标记（CSS 按 [data-theme="glass"] 换肤） */
  function themeAttr(el) {
    if (el) el.setAttribute('data-theme', uiTheme);
  }

  /** 主题变化后同步所有已存在的自建元素（FAB/菜单/遮罩/译文块等） */
  function syncThemeToExisting() {
    var els = document.querySelectorAll(
      '.ai-translate-fab, .ai-fab-menu, .ai-picker-overlay, .ai-image-picker-overlay, ' +
      '.ai-image-selection-box, .ai-translation, .' + PDF_TRANSLATION_CLASS
    );
    for (var i = 0; i < els.length; i++) {
      els[i].setAttribute('data-theme', uiTheme);
    }
  }

  // PDF viewer 判定（同一逻辑原先在三处内联，收敛到这里）
  function isPdfViewerPage() {
    return location.protocol === 'chrome-extension:' &&
      location.pathname.toLowerCase().indexOf('pdf-viewer.html') !== -1;
  }

  // 诊断探针（顶部即写；PDF 段落识别是纯函数，暴露出来便于实测与排障）
  if (typeof window !== 'undefined' && isPdfViewerPage()) {
    window.__ptDebug = {
      version: 7,
      isPdfViewerPage: isPdfViewerPage,
      collectPdfParagraphs: collectPdfParagraphs,
      groupPdfParagraphs: groupPdfParagraphs,
      detectPdfGutter: function (pageEl) {
        var r = pageEl.getBoundingClientRect();
        return detectPdfGutter([], r.width);
      },
      pdfParagraphAt: pdfParagraphAt,
      pdfPageElement: pdfPageElement
    };
  }

  // PDF 文本层翻译：当前 hover 的段落 + 浮层类名
  var currentPdfPara = null;
  var PDF_TRANSLATION_CLASS = 'ai-pdf-translation';

  var fabClickSuppressed = false;  // 拖动后的合成 click 不得切换菜单
  var menuOpenedByHover = false;   // 菜单是否由 hover 停留打开
var fabMenuHideTimer = null;
  var LOG_PREFIX = '[AI Translator][Page]';
  var MIN_TEXT_LENGTH = 2;
  // 可翻译块候选标签
  var PICKABLE_TAGS = ['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TD', 'TH', 'BLOCKQUOTE', 'PRE', 'DIV', 'SUMMARY'];
  // 用于 querySelectorAll 查找所有可翻译块
  var PICKABLE_SELECTOR = PICKABLE_TAGS.join(', ').toLowerCase();
  // 排除：交互元素内部不选（summary 是折叠标题承载文本，参与翻译，不排除）
  var INTERACTIVE_SELECTOR = 'button, a[href], [role="button"], [role="tab"], [role="switch"], ' +
    '[role="checkbox"], [role="radio"], [role="menuitem"], [role="menu"], [role="toolbar"], ' +
    '[contenteditable="true"], select, input, textarea';

  // 控件附属文本不翻译：无障碍标签（sr-only）、hover 提示（tooltip）、复制按钮文案等。
  // 这些文本平时靠 CSS 藏起来（clip/1px/opacity）或只在鼠标悬停时出现，
  // 一旦被当成正文翻译，insertTranslation 会在旁边插一个带边框背景的块级译文，
  // 直接炸版式（实测：文档站的「复制代码到剪贴板」按钮被翻成一个大色块）。
  //
  // 分两类选择器，别合并（这里踩过坑）：
  //  - 语义类属性只出现在真正的附属 UI 上，可以按祖先匹配
  //  - 类名子串在祖先里太常见，只能认元素自身：GitHub 把**整个 README** 包在
  //    <div class="js-snippet-clipboard-copy-unpositioned"> 里，用 closest() 匹配
  //    [class*=clipboard] 会让整块 README 的 picker 不出框、整页翻译也漏掉
  var NON_CONTENT_ANCESTOR_SELECTOR = '[role="tooltip"], [aria-hidden="true"], [hidden]';
  var NON_CONTENT_SELF_SELECTOR = [
    '[class*="sr-only"]',
    '[class*="visually-hidden"]',
    '[class*="visuallyhidden"]',
    '[class*="screen-reader"]',
    '[class*="element-invisible"]',
    '[class*="cdk-visually-hidden"]',
    '[class*="tooltip"]',
    '[class*="clipboard"]'
  ].join(', ');

  // 翻译缓存：缓存上下文模块（键 = text|targetLanguage|mode）
  // 语言/模式由模块内部订阅 storage 统一维护，读写同源，调用方不接触键维度
  var blockCache = CacheContext.create();
  // 请求代际：“还原整页”推进代际，使所有在途翻译（单块与批次）自动作废
  var pageGeneration = RequestGeneration.create();
  blockCache.bind(chrome.storage.sync);

  // ==================== DOM 工具 ====================

  function isVisible(el) {
    if (el.tagName === 'BODY') return true;
    var style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    // position:fixed 元素的 offsetParent 始终为 null（即便可见），
    // 必须特殊处理，否则 fixed/sticky 导航栏/侧边栏会被 picker 跳过
    if (el.offsetParent === null && style.position !== 'fixed') return false;
    return true;
  }

  /**
   * 判断元素是否属于「无障碍/控件附属文本」——看不见但存在，不该当正文翻译
   *
   * 典型：sr-only 的屏幕阅读器标签、只在 hover 时出现的 tooltip。
   * isVisible() 拦不住它们（display/visibility 都正常，只是被 clip / 1px / 透明 / 绝对定位藏起来）。
   */
  /**
   * 是否处于「渲染后的文档正文」容器（GitHub README 等）
   *
   * 这类容器里的 <a> 是正文的一部分（链接文字也是正文），不是导航/按钮。
   * picker 里要把它当作透明的，否则整行都是链接的段落（如
   * “openworker.com · Desktop App · Harness SDK · Issues”）一个框都框不到。
   */
  function isInsideRenderedDoc(el) {
    return !!(el && el.closest && el.closest('.markdown-body, [class*="markdown-body"]'));
  }

  function isNonContentText(el) {
    if (el.closest(NON_CONTENT_ANCESTOR_SELECTOR)) return true;
    // 类名类只能看元素自身（见选择器定义处的说明）
    if (el.matches(NON_CONTENT_SELF_SELECTOR)) return true;
    var style = window.getComputedStyle(el);
    // 经典 sr-only 写法：clip: rect(0,0,0,0)
    if (style.clip && /rect\(\s*0(px)?[,\s]+0(px)?[,\s]+0(px)?[,\s]+0(px)?\s*\)/.test(style.clip)) return true;
    // 现代写法：clip-path: inset(50%)
    if (style.clipPath && /inset\(\s*50%/.test(style.clipPath)) return true;
    // font-size: 0 / 透明文字（常见于「仅屏读」与占位提示）
    if (parseFloat(style.fontSize) < 1) return true;
    if (style.color === 'transparent' || /rgba\([^)]*,\s*0\s*\)$/.test(style.color)) return true;
    // 1px×1px 的屏读文本
    var rect = el.getBoundingClientRect();
    if (rect.width < 4 && rect.height < 4) return true;
    // hover 提示/浮层小字：绝对定位 + 小尺寸 + 短文本。
    // 这是 tooltip 的通用形态，未必带 tooltip 类名或 role="tooltip"；
    // 翻译它会在旁边插一个块级译文（带边框背景），直接把版式炸掉。
    // 阈值取得保守：宽 ≤320 / 高 ≤60 / 文本 ≤80 字，正常正文/导航/卡片都不会命中。
    var pos = style.position;
    if ((pos === 'absolute' || pos === 'fixed') &&
        rect.width <= 320 && rect.height <= 60 &&
        el.textContent.trim().length <= 80) return true;
    return false;
  }

  /**
   * 判断元素是否为代码块（不应翻译）
   * - <code> 元素本身
   * - <pre> 包含 <code> 子元素
   * - 任何块：移除所有 <code> 子元素后剩余文本不足 MIN_TEXT_LENGTH（即内容主要来自 code）
   *
   * 性能优化：旧实现用 cloneNode(true) 克隆整个子树再 remove，
   * 对大块元素性能差。新实现只统计 <code> 元素的总文本长度，
   * 与元素总文本长度比较，避免 DOM 克隆开销。
   */
  function isCodeBlock(el) {
    if (el.tagName === 'CODE') return true;
    if (el.tagName === 'PRE') return true;
    var codeEls = el.querySelectorAll('code');
    if (codeEls.length === 0) return false;
    var totalLen = el.textContent.trim().length;
    if (totalLen < MIN_TEXT_LENGTH) return true;
    var codeLen = 0;
    for (var i = 0; i < codeEls.length; i++) {
      codeLen += codeEls[i].textContent.trim().length;
    }
    // code 文本占比 > 70% 视为代码块
    return codeLen / totalLen > 0.7;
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

  async function translateWithSplitting(text) {
    text = text.replace(/\s+/g, ' ').trim();
    // 仅超长文本按句切分：短文本整段单请求（避免逐句请求放大延迟与费用，中英文行为一致）
    if (!needsSplitting(text)) {
      return await translateSingle(text);
    }
    var chunks = splitSentences(text);
    if (chunks.length === 1) {
      return await translateSingle(text);
    }
    var results = [];
    for (var i = 0; i < chunks.length; i++) {
      results.push(await translateSingle(chunks[i]));
    }
    // 用空格拼接译文：英→英/英→法等非中文目标语言需要保留句间分隔；
    // 中文目标语言下译文本身的标点已含句号，多余空格不影响阅读
    return results.join(' ');
  }

  // ==================== 单块翻译 ====================

  /**
   * 构建可翻译文本：遍历块内子树，<code> 元素的内容用占位符（[[c0]]）替换
   * ——混合内容块（如 <td>正文 <code>--fix</code> 更多正文</td>）整体翻译时，
   * 代码片段保持原样不翻译；占位符在译文渲染前经 CodeFragments.restore 还原。
   * 返回 { text, fragments }：text 为可翻译文本，fragments 为按序收集的 code 内容。
   */
  function buildTranslatableText(el) {
    var fragments = [];
    var text = '';
    (function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        text += node.nodeValue;
        return;
      }
      if (node.tagName === 'CODE') {
        fragments.push(node.textContent);
        text += CodeFragments.placeholder(fragments.length - 1);
        return;
      }
      for (var i = 0; i < node.childNodes.length; i++) {
        walk(node.childNodes[i]);
      }
    })(el);
    return { text: text.trim(), fragments: fragments };
  }

  /**
   * 翻译单个区块：内存 LRU → IndexedDB → API，命中即插入，否则翻译后插入并写缓存
   * 混合内容块中的 <code> 内容以占位符形式翻译，渲染前还原为原样
   */
  async function translateSingleBlock(blockEl) {
    // <code> 内容占位（保持原样不翻译）；缓存键/值均为占位符形态，还原只发生在渲染
    var built = buildTranslatableText(blockEl);
    var text = built.text;
    if (text.length < MIN_TEXT_LENGTH) return;
    // 代码块不翻译
    if (isCodeBlock(blockEl)) return;
    // 防止并发重复翻译：标记 pending 状态
    // findPickable / collectLeafTextBlocks 会跳过 data-ai-translated 的块，
    // 但属性是在 insertTranslation 才设置的——API 请求期间用户可能再次进
    // picker 模式点同一块，触发重复 API 调用。这里用 'pending' 占位
    if (blockEl.hasAttribute('data-ai-translated')) return;
    blockEl.setAttribute('data-ai-translated', 'pending');
    // 并发表面：只读取当前代，不推进（否则并发的块会互相作废）
    var token = pageGeneration.epoch();

    try {
      // 查询顺序 LRU → IndexedDB → API → 回填，由缓存上下文模块单点实现。
      // 代际校验放在取数回调内：过期结果不进入缓存（缓存模块只在 fetchFn 成功时回填）
      var translation = await blockCache.withCache(text, function () {
        return translateWithSplitting(text).then(function (value) {
          if (!pageGeneration.isCurrent(token)) {
            throw new Error('STALE_TRANSLATION');
          }
          return value;
        });
      });
      if (!pageGeneration.isCurrent(token)) {
        blockEl.removeAttribute('data-ai-translated');
        return;
      }
      // 还原 <code> 占位符为原始内容
      translation = CodeFragments.restore(translation, built.fragments);
      // insertTranslation 会把 data-ai-translated 从 'pending' 改成 'true'
      insertTranslation(blockEl, translation);
    } catch (err) {
      // 翻译失败或已过期：清除 pending 标记，允许下次重试
      blockEl.removeAttribute('data-ai-translated');
      if (err && err.message === 'STALE_TRANSLATION') return;
      throw err;
    }
  }

  // ==================== 插入 + 取消 ====================

  function insertTranslation(blockEl, translation) {
    var tag = blockEl.tagName;
    var wrapper;

    if (tag === 'LI') {
      wrapper = document.createElement('li');
    } else if (tag === 'TD' || tag === 'TH') {
      // 表格单元格内只能放块级子元素
      wrapper = document.createElement('div');
    } else if (tag === 'SUMMARY') {
      // details 折叠时只渲染第一个 summary 子元素——兄弟插入的译文会被折叠隐藏，
      // 必须追加到 summary 内部（summary 内不能嵌套 summary，用 span + display:block 分行）
      wrapper = document.createElement('span');
      wrapper.style.display = 'block';
    } else {
      // 用与原文相同的标签（p→p, h1→h1, blockquote→blockquote 等）
      // 作为兄弟元素插入时结构合法，且继承页面天然的段落间距
      wrapper = document.createElement(tag.toLowerCase());
    }

    wrapper.className = 'ai-translation';
    wrapper.textContent = translation;
    themeAttr(wrapper);
    wrapper.setAttribute('data-ai-is-translation', 'true');
    blockEl.setAttribute('data-ai-translated', 'true');

    // 兄弟插入才需要压缩原文 margin-bottom 使译文紧贴原文；取消时恢复
    // （summary 为块内追加，无此需求）
    if (tag !== 'SUMMARY') {
      var origMarginBottom = blockEl.style.getPropertyValue('margin-bottom');
      var origMarginPriority = blockEl.style.getPropertyPriority('margin-bottom');
      blockEl.style.setProperty('margin-bottom', '4px', 'important');
      blockEl.setAttribute('data-ai-orig-mb', origMarginBottom);
      blockEl.setAttribute('data-ai-orig-mb-pri', origMarginPriority);
    }

    // 取消按钮
    var cancelBtn = document.createElement('span');
    cancelBtn.className = 'ai-translation-cancel';
    cancelBtn.textContent = '\u00D7';
    cancelBtn.setAttribute('title', '取消此段译文');
    cancelBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      wrapper.remove();
      blockEl.removeAttribute('data-ai-translated');
      // 恢复原文原始 margin-bottom
      blockEl.style.removeProperty('margin-bottom');
      var savedMb = blockEl.getAttribute('data-ai-orig-mb');
      var savedPri = blockEl.getAttribute('data-ai-orig-mb-pri');
      if (savedMb && savedMb !== '') {
        blockEl.style.setProperty('margin-bottom', savedMb, savedPri || '');
      }
      blockEl.removeAttribute('data-ai-orig-mb');
      blockEl.removeAttribute('data-ai-orig-mb-pri');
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

    if (tag === 'TD' || tag === 'TH' || tag === 'SUMMARY') {
      // 块内追加：表格单元格（只能放块级子元素）与折叠 details 的 summary
      // （译文必须位于第一个 summary 内部才能在折叠时可见）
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
    themeAttr(overlay);
    overlay.style.display = 'none';
    document.documentElement.appendChild(overlay);

    // 禁用文本选择
    savedUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';

    document.addEventListener('mousemove', onPickerMove, true);
    document.addEventListener('click', onPickerClick, true);
    document.addEventListener('keydown', onPickerKeyDown, true);
    document.addEventListener('mousedown', onPickerMouseDown, true);

    Toast.show('点击要翻译的区块，按 Esc 退出', 'info');
    debugLog(LOG_PREFIX, 'Picker mode entered');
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
    debugLog(LOG_PREFIX, 'Picker mode exited');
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
    // 排除 FAB 与 toast（picker 模式不可翻译自身 UI）
    if (el.closest('.ai-translate-fab, #ai-translate-toast')) return null;
    // 排除交互元素内部（渲染文档正文里的链接除外——那是正文文字，不是导航/按钮）
    var interactive = el.closest(INTERACTIVE_SELECTOR);
    if (interactive && !(interactive.tagName === 'A' && isInsideRenderedDoc(interactive))) return null;
    // 排除无障碍/提示文本（复制按钮的 tooltip、sr-only 标签）
    if (isNonContentText(el)) return null;

    // 向上找最近的候选块
    var node = el;
    while (node && node !== document.body) {
      if (PICKABLE_TAGS.indexOf(node.tagName) !== -1 &&
          isVisible(node) &&
          !isNonContentText(node) &&
          !node.hasAttribute('data-ai-translated') &&
          !isCodeBlock(node) &&
          node.textContent.trim().length >= MIN_TEXT_LENGTH &&
          // 折叠 details 内仅 summary（折叠标题）可见可翻译，其余内容跳过
          (!node.closest('details:not([open])') || node.closest('summary'))) {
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

    if (isPdfViewerPage()) {
      // 覆盖层自身会挡住 elementFromPoint，先临时隐藏再探测（与 findPickable 一致）
      var prevDisplay = overlay ? overlay.style.display : null;
      if (overlay) overlay.style.display = 'none';
      var hitEl = document.elementFromPoint(e.clientX, e.clientY);
      if (overlay && prevDisplay !== null) overlay.style.display = prevDisplay;
      var pdfPage = pdfPageElement(hitEl);
      var para = pdfPage ? pdfParagraphAt(pdfPage, e.clientX, e.clientY) : null;
      currentPdfPara = para ? { pageEl: pdfPage, para: para } : null;
      currentPick = null;
      if (currentPdfPara) {
        var pr = pdfPage.getBoundingClientRect();
        positionOverlay({
          left: pr.left + para.left,
          top: pr.top + para.top,
          width: Math.max(4, para.right - para.left),
          height: Math.max(4, para.bottom - para.top)
        });
      } else if (overlay) {
        overlay.style.display = 'none';
      }
      return;
    }

    var pick = findPickable(e.clientX, e.clientY);
    currentPick = pick;
    if (pick) {
      positionOverlay(pick.getBoundingClientRect());
    } else if (overlay) {
      overlay.style.display = 'none';
    }
  }

  // ==================== PDF 文本层段落 ====================
  //
  // PDF.js 把每页文本渲染成 <div class="textLayer"><span>…</span></div>，span 是碎片
  // （常按行切分、甚至缺空格）。这里把 span 按行聚簇、再把连续行合并成段落，
  // 于是"点一下翻译一段"和"翻译本页"都用同一套块模型，且完全不依赖 Vision/OCR。

  /** 找到元素所属的 PDF 页容器（.page） */
  function pdfPageElement(el) {
    if (!el) return null;
    if (el.closest) return el.closest('.page');
    return null;
  }

  /**
   * 取一页的段落模型（坐标为相对 .page 的百分比，缩放后依然对齐）
   *
   * 字号是切段的重要信号：规格书里「1 Features」这类标题与正文如果被并成一段，
   * 浮层会变得又高又要内部滚动，且译文用正文字号渲染标题。因此：
   *  - 记录每行的字号，行间字号差 > 15% 就断开
   *  - 段落字号明显大于页面中位字号且文本短 → 标记为标题，浮层按标题字号渲染
   */
  /**
   * 找页面中部的垂直空白沟（双栏排版的分界线）。
   * 返回沟的中心 x 坐标（CSS px），单栏时返回 null。
   */
  function detectPdfGutter(lines, pageWidth) {
    if (!lines.length || !pageWidth) return null;
    var BINS = 100;
    var cover = [];
    for (var b = 0; b < BINS; b++) cover.push(0);
    lines.forEach(function (l) {
      var a = Math.max(0, Math.floor((l.left / pageWidth) * BINS));
      var e = Math.min(BINS - 1, Math.ceil((l.right / pageWidth) * BINS));
      for (var i = a; i <= e; i++) cover[i]++;
    });
    // 用相对阈值：规格书里页眉/页脚/表格行会横穿整页，绝对"零覆盖"不存在，
    // 但栏间空白处的覆盖行数会明显低于其它区域。
    var maxCover = 0;
    for (var m = 0; m < BINS; m++) if (cover[m] > maxCover) maxCover = cover[m];
    var freeMax = Math.max(2, Math.round(maxCover * 0.35));
    var bestStart = -1, bestLen = 0, run = 0;
    for (var i = 30; i <= 70; i++) {
      if (cover[i] <= freeMax) {
        run++;
        if (run > bestLen) { bestLen = run; bestStart = i - run + 1; }
      } else {
        run = 0;
      }
    }
    if (bestLen < 3) return null;   // 没有明显空白沟：按单栏处理
    return ((bestStart + bestLen / 2) / BINS) * pageWidth;
  }

  function collectPdfParagraphs(pageEl) {
    if (!pageEl) return [];
    var layer = pageEl.querySelector('.textLayer');
    if (!layer) return [];
    // 悬停时会反复调用：按渲染尺寸缓存，缩放后自动失效
    var cacheKey = Math.round(pageEl.clientWidth) + 'x' + Math.round(pageEl.clientHeight);
    if (pageEl.__aiPdfParaCache && pageEl.__aiPdfParaCache.key === cacheKey) {
      return pageEl.__aiPdfParaCache.paras;
    }
    var spans = [].slice.call(layer.querySelectorAll('span')).filter(function (sp) {
      return sp.textContent && sp.textContent.trim().length > 0;
    });
    if (!spans.length) return [];

    var pageRect = pageEl.getBoundingClientRect();
    if (!pageRect.width || !pageRect.height) return [];

    var items = [];
    spans.forEach(function (sp) {
      var r = sp.getBoundingClientRect();
      if (!r.width || !r.height) return;
      var fs = 0;
      try {
        fs = parseFloat(getComputedStyle(sp).fontSize) || 0;
      } catch (e) {}
      items.push({
        text: sp.textContent,
        top: r.top - pageRect.top,
        bottom: r.bottom - pageRect.top,
        left: r.left - pageRect.left,
        right: r.right - pageRect.left,
        h: r.height,
        fs: fs || r.height
      });
    });
    if (!items.length) return [];

    // 1) 按 y 聚成行（左右分栏时，同 y 但水平间距很大的要分开——否则会把两栏拼进同一段）
    items.sort(function (a, b) { return a.top - b.top || a.left - b.left; });
    var colGap = Math.max(24, pageRect.width * 0.08);
    var lines = [];
    items.forEach(function (it) {
      var line = lines[lines.length - 1];
      var tol = Math.max(2, it.h * 0.45);
      if (line && Math.abs(it.top - line.top) <= tol && (it.left - line.right) <= colGap) {
        line.items.push(it);
        line.top = Math.min(line.top, it.top);
        line.bottom = Math.max(line.bottom, it.bottom);
        line.left = Math.min(line.left, it.left);
        line.right = Math.max(line.right, it.right);
        line.h = Math.max(line.h, it.h);
        line.fs = Math.max(line.fs || 0, it.fs);
      } else {
        lines.push({
          items: [it], top: it.top, bottom: it.bottom,
          left: it.left, right: it.right, h: it.h, fs: it.fs
        });
      }
    });

    // 2) 行内拼接（按 x 排序；间距大时补空格，修 PDF.js 丢空格的问题）
    lines.forEach(function (line) {
      line.items.sort(function (a, b) { return a.left - b.left; });
      var out = '';
      line.items.forEach(function (it, i) {
        var t = it.text;
        if (i > 0) {
          var prev = line.items[i - 1];
          var gap = it.left - prev.right;
          var needsSpace = gap > Math.max(1.5, line.h * 0.16);
          if (needsSpace && !/\s$/.test(out) && !/^\s/.test(t)) out += ' ';
        }
        out += t;
      });
      line.text = out.replace(/\s+/g, ' ').trim();
    });

    // 2.5) 分栏检测：规格书常见双栏。若用整页宽度判定"是否满行"，每栏的行永远都算不满行，
    //      会被切成一行一段（实测 81 段），所以先找页面中部的空白沟，按自己的栏宽判定。
    var gutter = detectPdfGutter(lines, pageRect.width);
    var colRight = {};
    lines.forEach(function (line) {
      line.col = gutter === null ? 0
        : (line.right <= gutter + 2 ? 0 : (line.left >= gutter - 2 ? 1 : -1));
      if (line.col === -1) return;
      colRight[line.col] = Math.max(colRight[line.col] || 0, line.right);
    });

    // 3) 相邻行合并成段落：按"栏"各自串链。
    //    双栏页里左右两栏的行是交错的，用"上一个段落"当邻居会一直取到另一栏的段，
    //    于是每行都断成一段（实测 87 段）；按栏各自记住上一段才是正确的邻居。
    var paras = [];
    var chain = {};
    lines.forEach(function (line) {
      if (!line.text) return;
      var prev = chain[line.col];
      var gap = prev ? line.top - prev.bottom : 0;
      var refRight = prev ? (line.col === -1 ? pageRect.width : (colRight[line.col] || pageRect.width)) : 0;
      var prevFullWidth = prev && (refRight - prev.right) < Math.max(24, refRight * 0.10);
      var sameSize = prev && Math.abs(line.fs - prev.fs) <= Math.max(1, Math.max(line.fs, prev.fs) * 0.15);
      // 项目符号开头 = 新条目（规格书的规格列表逐条独立，不应并成一大块）
      var newItem = /^[•●▪◦‣·*]/.test(line.text);
      // 不按"句号收尾"断段：双栏规格书里一段常含多句，按句号断会切出半句碎片，
      // 反而让译文更放不下。正常行距 + 上一行满行 + 字号相同已足够可靠。
      if (prev && !newItem && gap >= -1 && gap <= Math.max(3, line.h * 0.85) && prevFullWidth && sameSize) {
        prev.text += (/-$/.test(prev.text) ? '' : ' ') + line.text;
        prev.bottom = Math.max(prev.bottom, line.bottom);
        prev.right = Math.max(prev.right, line.right);
        return;
      }
      var para = {
        text: line.text, top: line.top, bottom: line.bottom,
        left: line.left, right: line.right, h: line.h, fs: line.fs, col: line.col
      };
      paras.push(para);
      chain[line.col] = para;
    });

    // 4) 标题识别：字号 ≥ 页面中位字号 1.18 倍且文本较短
    var sizes = lines.map(function (l) { return l.fs; }).sort(function (a, b) { return a - b; });
    var medianFs = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;

    var W = pageRect.width, H = pageRect.height;
    var out = paras
      .filter(function (p) { return p.text.length >= MIN_TEXT_LENGTH; })
      .map(function (p, i) {
        var isHeading = medianFs > 0 && p.fs >= medianFs * 1.18 && p.text.length <= 80;
        return {
          index: i,
          text: p.text,
          left: p.left, top: p.top, right: p.right, bottom: p.bottom,
          leftPct: (p.left / W) * 100,
          topPct: (p.top / H) * 100,
          bottomPct: (p.bottom / H) * 100,
          widthPct: ((p.right - p.left) / W) * 100,
          lineH: p.h,
          fontSize: p.fs,
          col: p.col,
          heading: isHeading
        };
      });
    pageEl.__aiPdfParaCache = { key: cacheKey, paras: out };
    return out;
  }

  /** 取点击位置所在的段落 */
  function pdfParagraphAt(pageEl, clientX, clientY) {
    var paras = collectPdfParagraphs(pageEl);
    if (!paras.length) return null;
    var pageRect = pageEl.getBoundingClientRect();
    var x = clientX - pageRect.left;
    var y = clientY - pageRect.top;
    for (var i = 0; i < paras.length; i++) {
      var para = paras[i];
      // 纵向放宽 2px；横向命中行内即可（右侧空白也允许，便于点中）
      if (y >= para.top - 2 && y <= para.bottom + 2 &&
          x >= para.left - 8 && x <= Math.max(para.right, pageRect.width - 8)) {
        return para;
      }
    }
    return null;
  }

  /**
   * 在页面上插入原位译文浮层。
   *
   * PDF 是 canvas 渲染，插入内容无法把后续内容"推下去"，因此必须做布局决策：
   *  - 段落下方有足够空白（且不和已插入浮层/下一段重叠）→ 贴在下方（不遮原文）
   *  - 否则 → 原位覆盖该段落（自动缩字号 + 内部滚动），绝不压住别的段落
   * 两种模式都可用：点击浮层可临时隐藏，看到原文。
   */
  /**
   * 已占用区间：直接从现有浮层量取（相对 .page），因此缩放、手动关闭后自动一致，
   * 不需要额外的状态数组去维护。
   */
  function usedBands(pageEl, pageRect) {
    var boxes = pageEl.querySelectorAll('.' + PDF_TRANSLATION_CLASS);
    var bands = [];
    for (var i = 0; i < boxes.length; i++) {
      var r = boxes[i].getBoundingClientRect();
      if (!r.height) continue;
      bands.push({
        top: r.top - pageRect.top, bottom: r.bottom - pageRect.top,
        left: r.left - pageRect.left, right: r.right - pageRect.left
      });
    }
    return bands;
  }

  function insertPdfTranslationBox(pageEl, para, translation, blocks) {
    var key = para.topPct.toFixed(2) + ':' + para.leftPct.toFixed(2);
    var existing = pageEl.querySelector('.' + PDF_TRANSLATION_CLASS + '[data-key="' + key + '"]');
    if (existing) return existing;

    var pageRect = pageEl.getBoundingClientRect();
    var bands = usedBands(pageEl, pageRect);

    // 1) 估算浮层高度：按字符数与宽度推算（CJK 更宽），并在覆盖模式下受段落高度约束
    var boxWidthPct = Math.max(22, Math.min(92, para.widthPct + 6));
    var boxWidthPx = (boxWidthPct / 100) * pageRect.width;
    var fontSize = para.heading
      ? Math.max(12, Math.min(26, Math.round((para.fontSize || para.lineH) * 0.95)))
      : Math.max(10, Math.min(14, Math.round(para.lineH * 0.9)));
    var approxCharsPerLine = Math.max(8, Math.floor(boxWidthPx / (fontSize * 1.05)));
    var approxLines = Math.ceil(translation.length / approxCharsPerLine);
    var estimatedHeight = approxLines * fontSize * 1.5 + 10;

    // 2) 障碍物只算"水平方向真的会碰到"的浮层。双栏页里另一栏的浮层不是障碍 ——
    //    之前不分栏就一律避开，导致右栏整段被判成"没空间"而全部跳过。
    var boxLeft = para.left;
    var boxRight = Math.min(pageRect.width, para.left + boxWidthPx);
    var obstacles = bands.filter(function (b) {
      return b.right > boxLeft + 1 && b.left < boxRight - 1;
    });

    // 3) 纵向区间：下界 = 下一段 / 下方浮层 / 页面底部三者最近者
    var nextTop = pageRect.height - 2;
    var paras = (blocks && blocks.length) ? blocks : collectPdfParagraphs(pageEl);
    paras.forEach(function (other) {
      var sameCol = para.col === undefined || other.col === undefined || para.col === -1 || other.col === para.col;
      if (sameCol && other.top > para.bottom + 1 && other.top < nextTop) nextTop = other.top;
    });
    obstacles.forEach(function (b) {
      if (b.top > para.bottom + 1 && b.top < nextTop) nextTop = b.top;
    });

    // 上界：上一段的浮层可能向下长了一截压住本段开头，那就整体往下让位
    var top = para.top;
    for (var guard = 0; guard < 20; guard++) {
      var hit = null;
      for (var bi = 0; bi < obstacles.length; bi++) {
        var ob = obstacles[bi];
        if (ob.bottom > top && ob.top <= top + 2 && (!hit || ob.bottom > hit.bottom)) hit = ob;
      }
      if (!hit) break;
      top = hit.bottom + 2;
    }
    var bottom = nextTop;
    obstacles.forEach(function (b) {
      if (b.top > top + 2 && b.top < bottom) bottom = b.top - 2;
    });
    var room = bottom - top;
    var freeBelow = bottom - (para.bottom + 3);

    // 贴下方：下方空白放得下就放（不遮原文）
    var placeBelow = freeBelow >= Math.min(estimatedHeight, 64) && para.bottom >= top;

    var box = document.createElement('div');
    box.className = PDF_TRANSLATION_CLASS;
    themeAttr(box);
    box.setAttribute('data-ai-is-translation', 'true');
    box.setAttribute('data-key', key);
    box.__aiPara = para;
    box.textContent = translation;
    box.style.setProperty('left', para.leftPct + '%', 'important');
    box.style.setProperty('max-width', boxWidthPct + '%', 'important');

    if (placeBelow) {
      box.setAttribute('data-mode', 'below');
      box.style.setProperty('top', 'calc(' + para.bottomPct + '% + 3px)', 'important');
      box.style.setProperty('font-size', fontSize + 'px', 'important');
      box.style.setProperty('max-height', Math.max(48, freeBelow) + 'px', 'important');
    } else {
      // 原位覆盖：至少盖住该段落；下方还有空白就继续向下长（少滚动、不压别的段）
      if (room < 14) return null;   // 挤不出空间又不该压住别的译文：宁可不插
      var paraHeight = Math.max(14, para.bottom - para.top);
      var coverHeight = Math.min(Math.max(paraHeight, estimatedHeight + 6), room);
      box.setAttribute('data-mode', 'cover');
      box.style.setProperty('top', Math.round(top) + 'px', 'important');
      box.style.setProperty('height', Math.round(coverHeight) + 'px', 'important');
      var fitFont = Math.max(9, Math.min(fontSize, Math.floor(coverHeight / Math.max(1, approxLines) / 1.5)));
      box.style.setProperty('font-size', fitFont + 'px', 'important');
      box.style.setProperty('overflow', 'auto', 'important');
    }

    // 点击浮层本体：临时隐藏（看到原文），再点恢复
    box.addEventListener('click', function (e) {
      if (e.target && e.target.className === 'ai-pdf-translation-cancel') return;
      box.classList.toggle('is-peek');
    });

    var cancel = document.createElement('span');
    cancel.className = 'ai-pdf-translation-cancel';
    cancel.textContent = '\u00D7';
    cancel.setAttribute('title', '取消此段译文');
    cancel.addEventListener('click', function (e) {
      e.stopPropagation();
      box.remove();
    });
    box.appendChild(cancel);

    if (window.getComputedStyle(pageEl).position === 'static') {
      pageEl.style.setProperty('position', 'relative');
    }
    pageEl.appendChild(box);
    return resolvePdfBoxCollision(pageEl, box);
  }

  /**
   * PDF 单段点击后的进行中骨架：按段落坐标盖一块静态占位，提示“正在翻译”。
   * 只是视觉占位——类名与 .ai-pdf-translation 区分开，不参与 usedBands/碰撞裁剪；
   * 译文到达后摘掉骨架，再由 insertPdfTranslationBox 一次性估算并定位真实浮层。
   */
  function createPdfPendingSkeleton(pageEl, para) {
    var box = document.createElement('div');
    box.className = 'ai-pdf-translation-pending';
    box.setAttribute('data-ai-translated', 'pending');
    box.setAttribute('aria-hidden', 'true');
    box.style.setProperty('left', para.left + 'px', 'important');
    box.style.setProperty('top', para.top + 'px', 'important');
    box.style.setProperty('width', Math.max(16, para.right - para.left) + 'px', 'important');
    box.style.setProperty('height', Math.max(14, para.bottom - para.top) + 'px', 'important');
    if (window.getComputedStyle(pageEl).position === 'static') {
      pageEl.style.setProperty('position', 'relative');
    }
    pageEl.appendChild(box);
    return box;
  }

  /**
   * 插入后再量一次真实位置，与已有浮层碰撞就裁高度（或放弃）。
   * 前面的估算受"并发翻译完成顺序"影响，不能保证零重叠；这里做最后的硬保证。
   */
  function resolvePdfBoxCollision(pageEl, box) {
    var r = box.getBoundingClientRect();
    if (!r.height) return box;
    var pageRect = pageEl.getBoundingClientRect();
    var others = [].slice.call(pageEl.querySelectorAll('.' + PDF_TRANSLATION_CLASS)).filter(function (b) {
      return b !== box;
    });
    var MARGIN = 2;
    var bottomLimit = r.bottom;
    others.forEach(function (other) {
      var o = other.getBoundingClientRect();
      if (!o.height) return;
      if (o.right <= r.left + 1 || o.left >= r.right - 1) return;  // 横向不相交
      if (o.top >= r.top && o.top < bottomLimit) bottomLimit = o.top - MARGIN;
    });
    if (bottomLimit >= r.bottom - 1) return box;

    var h = Math.round(bottomLimit - r.top);
    if (h < 14) {
      box.remove();
      return null;
    }
    box.style.setProperty('top', Math.round(r.top - pageRect.top) + 'px', 'important');
    box.style.setProperty('height', h + 'px', 'important');
    box.style.setProperty('overflow', 'auto', 'important');
    return box;
  }

  /** 翻译单个 PDF 段落（复用缓存上下文与请求代际） */
  async function translatePdfParagraph(pageEl, para, blocks, options) {
    if (!para || !para.text || para.text.length < MIN_TEXT_LENGTH) return null;
    var key = para.topPct.toFixed(2) + ':' + para.leftPct.toFixed(2);
    if (pageEl.querySelector('.' + PDF_TRANSLATION_CLASS + '[data-key="' + key + '"]')) return null;

    var token = pageGeneration.epoch();
    // 进行中骨架只给 picker 单段入口；整页批量（translatePdfVisiblePages）保持原行为
    var skeleton = options && options.pending ? createPdfPendingSkeleton(pageEl, para) : null;
    var translation;
    try {
      translation = await blockCache.withCache(para.text, function () {
        return translateWithSplitting(para.text).then(function (value) {
          if (!pageGeneration.isCurrent(token)) throw new Error('STALE_TRANSLATION');
          return value;
        });
      });
    } finally {
      // 成功/失败/过期都摘掉骨架；真实浮层随后一次性定位，绝不边流边重排
      if (skeleton) skeleton.remove();
    }
    if (!pageGeneration.isCurrent(token)) return null;
    return insertPdfTranslationBox(pageEl, para, translation, blocks);
  }

  /** 翻译当前可见页（PDF 的"翻译本页"入口） */
  /**
   * 整页翻译用的"块"：把相邻同缩进的项目符号行聚成一组。
   *
   * 逐条翻译时每条只有一行高（~20px），中文译文放不下只能滚动；成组后浮层高度
   * 等于整组高度，一个框就能放下整组译文，读起来也像一份列表。
   * （picker 仍然按单段命中，保持精确点选）
   */
  function groupPdfParagraphs(pageEl) {
    var paras = collectPdfParagraphs(pageEl);
    if (!paras.length) return [];
    var pageRect = pageEl.getBoundingClientRect();
    var W = pageRect.width, H = pageRect.height;
    var isBullet = function (t) { return /^[•●▪◦‣·]/.test(t); };
    var out = [];
    paras.forEach(function (p) {
      if (isBullet(p.text.trim())) {
        // 双栏排版时两栏段落交错排列，所以不能只看"上一条"，
        // 要回溯找同缩进、紧邻其上的已分组块。
        var from = Math.max(0, out.length - 10);
        for (var i = out.length - 1; i >= from; i--) {
          var c = out[i];
          if (!c.group || Math.abs(c.left - p.left) >= 8) continue;
          var gap = p.top - c.bottom;
          if (gap >= -Math.max(8, p.lineH * 0.5) && gap <= Math.max(10, p.lineH * 1.2)) {
            c.text += '\n' + p.text;
            c.bottom = Math.max(c.bottom, p.bottom);
            c.right = Math.max(c.right, p.right);
            c.bottomPct = (c.bottom / H) * 100;
            c.widthPct = ((c.right - c.left) / W) * 100;
            c.count++;
            return;
          }
        }
      }
      out.push({
        index: out.length, text: p.text,
        left: p.left, top: p.top, right: p.right, bottom: p.bottom,
        leftPct: p.leftPct, topPct: p.topPct, bottomPct: p.bottomPct, widthPct: p.widthPct,
        lineH: p.lineH, fontSize: p.fontSize, heading: p.heading, col: p.col,
        group: isBullet(p.text.trim()), count: 1
      });
    });
    return out;
  }

  /**
   * 是否值得原位翻译：规格书里大量密集表格单元（"CC RESET"、"TEMPERATURE"）只有一行高，
   * 原位覆盖只会把表格糊成碎片且读不出上下文，这类直接跳过并如实计数。
   */
  function isTranslatablePdfBlock(p) {
    var text = (p.text || '').replace(/\s+/g, ' ').trim();
    if (text.length < 12) return false;
    if (!p.heading && !p.group && (p.bottom - p.top) < 16) return false;
    var letters = (text.match(/[A-Za-z一-龥]/g) || []).length;
    return letters >= 8;
  }

  async function translatePdfVisiblePages() {
    if (!isPdfViewerPage()) return;
    var pages = [].slice.call(document.querySelectorAll('#viewerContainer .page, .pdfViewer .page'));
    var visible = pages.filter(function (pg) {
      var r = pg.getBoundingClientRect();
      return r.bottom > 0 && r.top < window.innerHeight;
    });
    if (!visible.length) visible = pages.slice(0, 1);

    var jobs = [];
    var skipped = 0;
    visible.forEach(function (pageEl) {
      var blocks = groupPdfParagraphs(pageEl);
      blocks.forEach(function (para) {
        if (!isTranslatablePdfBlock(para)) { skipped++; return; }
        jobs.push({ pageEl: pageEl, para: para, blocks: blocks });
      });
    });
    if (!jobs.length) {
      Toast.show('本页没有可翻译的文本层（扫描件请用图片选区翻译）', 'warn');
      return;
    }

    var token = pageGeneration.epoch();
    Toast.show('正在翻译本页（' + jobs.length + ' 段）...', 'info');
    var CONCURRENCY = 3;
    var failed = 0;
    var done = 0;
    for (var i = 0; i < jobs.length; i += CONCURRENCY) {
      if (!pageGeneration.isCurrent(token)) break;
      var batch = jobs.slice(i, i + CONCURRENCY);
      await Promise.allSettled(batch.map(function (job) {
        return translatePdfParagraph(job.pageEl, job.para, job.blocks).then(function () {
          done++;
        }).catch(function (err) {
          failed++;
          console.warn(LOG_PREFIX, 'PDF paragraph translation failed:', err);
        });
      }));
    }
    if (!pageGeneration.isCurrent(token)) return;
    var skipNote = skipped > 0 ? '，跳过 ' + skipped + ' 处表格/密集区域' : '';
    if (failed > 0) {
      Toast.show(done + ' 段已翻译，' + failed + ' 段失败' + skipNote, 'warn');
    } else {
      Toast.show('本页已翻译（' + done + ' 段' + skipNote + '）', 'info');
    }
  }

  function revertPdfTranslations() {
    var boxes = document.querySelectorAll('.' + PDF_TRANSLATION_CLASS);
    for (var i = 0; i < boxes.length; i++) boxes[i].remove();
  }

  /**
   * 判断元素是否为叶子文本块（无可翻译子块）
   */
  function isLeafTextBlock(el) {
    return el.querySelector(PICKABLE_SELECTOR) === null;
  }

  /**
   * 收集容器内的叶子文本块（排除已翻译/不可见/交互元素/译文自身）
   */
  function collectLeafTextBlocks(root) {
    var blocks = [];
    var elements = root.querySelectorAll(PICKABLE_SELECTOR);
    for (var i = 0; i < elements.length; i++) {
      var el = elements[i];
      if (!isVisible(el)) continue;
      // 无障碍/提示文本（sr-only、tooltip、复制按钮文案）不翻译
      if (isNonContentText(el)) continue;
      if (el.hasAttribute('data-ai-translated')) continue;
      if (el.closest('.ai-translation')) continue;
      if (el.closest(INTERACTIVE_SELECTOR)) continue;
      // 折叠 details 内仅 summary（折叠标题）可见可翻译，其余内容（faq-body 等）跳过；
      // 展开后（open 属性）整棵子树正常收集
      if (el.closest('details:not([open])') && !el.closest('summary')) continue;
      if (isCodeBlock(el)) continue;
      // 跳过非叶子（含有子可翻译块）
      if (el.querySelector(PICKABLE_SELECTOR)) continue;
      if (el.textContent.trim().length < MIN_TEXT_LENGTH) continue;
      blocks.push(el);
    }
    return blocks;
  }

  /**
   * 批量翻译文本块：并发 5，单块失败不中断整批（Promise.allSettled）
   * 选区翻译与整页翻译共用这一份循环实现
   * @param {HTMLElement[]} blocks - 待翻译块
   * @returns {Promise<number>} 失败块数
   */
  async function translateBlocks(blocks, options) {
    var CONCURRENCY = 5;
    var failed = 0;
    var token = options && options.token;
    for (var i = 0; i < blocks.length; i += CONCURRENCY) {
      // 已被"还原"或不复为当前代际：停止取新批次（在途块由 translateSingleBlock 自行丢弃）
      if (token !== undefined && !pageGeneration.isCurrent(token)) break;
      var batch = blocks.slice(i, i + CONCURRENCY);
      await Promise.allSettled(batch.map(function (b) {
        return translateSingleBlock(b).catch(function (err) {
          failed++;
          console.warn(LOG_PREFIX, 'Block translation failed:', err);
        });
      }));
    }
    return failed;
  }

  /**
   * 翻译选取的区块：
   * - 叶子块直接翻译
   * - 容器块遍历内部所有叶子文本块，并发翻译
   */
  async function translatePickedBlock(blockEl) {
    if (isLeafTextBlock(blockEl)) {
      var leafText = buildTranslatableText(blockEl).text;
      await translateSingleBlock(blockEl);
      return { translated: leafText.length >= MIN_TEXT_LENGTH ? 1 : 0 };
    }
    var blocks = collectLeafTextBlocks(blockEl);
    if (blocks.length === 0) {
      // 无叶子块，降级为整块翻译（PDF 文本层等场景可能整块无正文）
      var wholeText = buildTranslatableText(blockEl).text;
      await translateSingleBlock(blockEl);
      return { translated: wholeText.length >= MIN_TEXT_LENGTH ? 1 : 0 };
    }
    Toast.show('正在翻译 ' + blocks.length + ' 个文本块...', 'info');
    await translateBlocks(blocks);
    return { translated: blocks.length };
  }

  // ==================== 整页翻译 ====================

  var pageAllTranslating = false;

  /**
   * 整页翻译：收集 document.body 下所有叶子文本块并批量翻译（并发 5）
   * - 复用 collectLeafTextBlocks 的全部过滤（不可见/交互元素/代码块/折叠/过短/已翻译）
   * - 就地替换原文（translateSingleBlock → insertTranslation）
   * - 幂等：翻译进行中忽略重复触发
   * - 结束时汇总失败块数量（429 限流重试由 HTTP 深模块负责）
   */
  async function translateAllPage() {
    if (pageAllTranslating) return;
    var blocks = collectLeafTextBlocks(document.body);
    if (blocks.length === 0) {
      Toast.show('没有可翻译的文本', 'info');
      return;
    }
    pageAllTranslating = true;
    var pageToken = pageGeneration.epoch();
    Toast.show('正在翻译整页（' + blocks.length + ' 个文本块）...', 'info');
    var failed = 0;
    try {
      failed = await translateBlocks(blocks, { token: pageToken });
    } finally {
      // 异常也不能让"翻译整页"永久失效
      pageAllTranslating = false;
    }
    if (failed > 0 && pageGeneration.isCurrent(pageToken)) {
      Toast.show(failed + ' 个文本块翻译失败，可再次触发翻译重试', 'warn');
    }
  }

  function onPickerClick(e) {
    if (!pickerActive) return;
    // 忽略 FAB 自身产生的 click（FAB 点击→mouseup→enterPickerMode→浏览器补发 click）
    // 合成事件（测试/脚本触发）的 target 可能是 document，做防御性判断
    var guardTarget = e.target;
    if (guardTarget && guardTarget.closest &&
        guardTarget.closest('.ai-translate-fab, .ai-fab-menu, #ai-translate-toast')) return;
    e.preventDefault();
    e.stopPropagation();
    // 立即停止冒泡，避免触发页面原有点击

    // PDF：翻译光标所在段落（与"翻译本页"共用同一套段落模型）
    if (isPdfViewerPage() && currentPdfPara) {
      var job = currentPdfPara;
      currentPdfPara = null;
      translatePdfParagraph(job.pageEl, job.para, null, { pending: true })
        .catch(function (err) {
          console.warn(LOG_PREFIX, 'PDF paragraph translation failed:', err);
          Toast.show(err.message || '翻译失败', 'error');
        });
      exitPickerMode();
      return;
    }

    var target = currentPick;
    if (target) {
      translatePickedBlock(target).then(function (result) {
        // PDF 文本层没有可翻译块时不再是"点了没反应"
        if (result && result.translated === 0) {
          Toast.show('这一块没有可翻译的正文（PDF 请点文本行，或改用图片选区翻译）', 'warn');
        }
      }).catch(function (err) {
        console.warn(LOG_PREFIX, 'Block translation failed:', err);
        Toast.show(err.message || '翻译失败', 'error');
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
    // FAB / 菜单 / toast 上的操作不算"点空白"，否则菜单项还没响应就先退出了模式
    if (e.target && e.target.closest && e.target.closest('.ai-translate-fab, .ai-fab-menu, #ai-translate-toast')) {
      return;
    }
    // 点空白（无 currentPick）退出
    if (!currentPick) {
      exitPickerMode();
    }
  }

  // ==================== 还原全部 ====================

  function revertAll() {
    // 推进代际：所有在途翻译（单块 + 整页批次 + PDF 段落）立即作废，不再插入译文
    pageGeneration.invalidate();
    revertPdfTranslations();
    var translations = document.querySelectorAll('.ai-translation');
    for (var i = 0; i < translations.length; i++) {
      translations[i].remove();
    }
    var originals = document.querySelectorAll('[data-ai-translated]');
    for (var j = 0; j < originals.length; j++) {
      var el = originals[j];
      el.removeAttribute('data-ai-translated');
      // 恢复原文原始 margin-bottom
      var savedMb = el.getAttribute('data-ai-orig-mb');
      var savedPri = el.getAttribute('data-ai-orig-mb-pri');
      if (savedMb !== null) {
        el.style.removeProperty('margin-bottom');
        if (savedMb && savedMb !== '') {
          el.style.setProperty('margin-bottom', savedMb, savedPri || '');
        }
        el.removeAttribute('data-ai-orig-mb');
        el.removeAttribute('data-ai-orig-mb-pri');
      }
    }
    // 注意：不调用 TranslationCache.clear()——还原只做 DOM 还原，
    // 缓存保留使「还原后再次翻译」能秒出（清缓存是 options 页按钮的专属语义）
    debugLog(LOG_PREFIX, 'Reverted all translations');
  }

  // ==================== Toast ====================
  // 唯一实现见 toast.js（Toast.show，info/warn/error 三色）；本文件不再自带副本

  function scheduleFabMenuHide() {
    cancelFabMenuHide();
    fabMenuHideTimer = setTimeout(function () {
      hideFabMenu();
    }, 300);
  }

  function cancelFabMenuHide() {
    if (fabMenuHideTimer) {
      clearTimeout(fabMenuHideTimer);
      fabMenuHideTimer = null;
    }
  }

  // ==================== FAB ====================

  // 软糖主题：菜单图标用内联 SVG（白色描边，坐在彩色渐变圆上），替代渲染差异大的 emoji
  var FAB_MENU_ICONS = {
    doc: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z"/><path d="M14 2v5h5"/><path d="M9 13h6M9 17h6"/></svg>',
    globe: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 3.8 5.7 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z"/></svg>',
    image: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="M4 19l5.5-5.5 3 3L17 12l3 3"/></svg>',
    revert: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>'
  };

  function fabMenuIcon(name) {
    return FAB_MENU_ICONS[name] || '';
  }

  /**
   * 鼠标悬停 FAB 时弹出小菜单，让用户选「文本选区翻译」或「图片选区翻译」
   * 菜单定位在 FAB 上方，鼠标移出 FAB/菜单后约 300ms 自动关闭
   */
  function showFabMenu(fab) {
    // 移除已有菜单
    hideFabMenu();

    var fabRect = fab.getBoundingClientRect();
    var menu = document.createElement('div');
    menu.className = 'ai-fab-menu';
    themeAttr(menu);

    // PDF：文本层整页翻译（文本型 PDF 不需要截图 OCR）
    if (isPdfViewerPage()) {
      var pdfItem = document.createElement('div');
      pdfItem.className = 'ai-fab-menu-item';
      pdfItem.innerHTML = '<span class="ai-fab-menu-icon">' + fabMenuIcon('doc') + '</span><span class="ai-fab-menu-label">翻译本页</span>';
      pdfItem.addEventListener('click', function (e) {
        e.stopPropagation();
        cancelFabMenuHide();
        hideFabMenu();
        translatePdfVisiblePages();
      });
      menu.appendChild(pdfItem);

      var pdfRevertItem = document.createElement('div');
      pdfRevertItem.className = 'ai-fab-menu-item';
      pdfRevertItem.innerHTML = '<span class="ai-fab-menu-icon">' + fabMenuIcon('revert') + '</span><span class="ai-fab-menu-label">还原 PDF 译文</span>';
      pdfRevertItem.addEventListener('click', function (e) {
        e.stopPropagation();
        cancelFabMenuHide();
        hideFabMenu();
        revertAll();
        Toast.show('已还原 PDF 译文', 'info');
      });
      menu.appendChild(pdfRevertItem);
    }

    // 整页翻译（普通网页；PDF 用上面的"翻译本页"）
    if (!isPdfViewerPage()) {
      var allItem = document.createElement('div');
      allItem.className = 'ai-fab-menu-item';
      allItem.innerHTML = '<span class="ai-fab-menu-icon">' + fabMenuIcon('doc') + '</span><span class="ai-fab-menu-label">翻译整页</span>';
      allItem.addEventListener('click', function (e) {
        e.stopPropagation();
        cancelFabMenuHide();
        hideFabMenu();
        translateAllPage();
      });
      menu.appendChild(allItem);
    }

    // 两个选项
    var textItem = document.createElement('div');
    textItem.className = 'ai-fab-menu-item';
    textItem.innerHTML = '<span class="ai-fab-menu-icon">' + fabMenuIcon('globe') + '</span><span class="ai-fab-menu-label">文本选区翻译</span>';
    textItem.addEventListener('click', function (e) {
      e.stopPropagation();
      cancelFabMenuHide();
      hideFabMenu();
      enterPickerMode();
    });

    var imageItem = document.createElement('div');
    imageItem.className = 'ai-fab-menu-item';
    imageItem.innerHTML = '<span class="ai-fab-menu-icon">' + fabMenuIcon('image') + '</span><span class="ai-fab-menu-label">图片选区翻译</span>';
    imageItem.addEventListener('click', function (e) {
      e.stopPropagation();
      cancelFabMenuHide();
      hideFabMenu();
      window.dispatchEvent(new CustomEvent('ai-translator:trigger-image-picker'));
    });

    menu.appendChild(textItem);
    menu.appendChild(imageItem);
    document.documentElement.appendChild(menu);

    // 菜单 hover：防止从 FAB 移到菜单时菜单消失
    menu.addEventListener('mouseenter', cancelFabMenuHide);
    menu.addEventListener('mouseleave', function () {
      scheduleFabMenuHide();
    });

    // 定位到 FAB 上方
    var menuRect = menu.getBoundingClientRect();
    var menuLeft = fabRect.left + fabRect.width / 2 - menuRect.width / 2;
    var menuTop = fabRect.top - menuRect.height - 8;
    // 边界 clamp
    menuLeft = Math.max(8, Math.min(window.innerWidth - menuRect.width - 8, menuLeft));
    if (menuTop < 8) {
      // 上方空间不足，放 FAB 下方
      menuTop = fabRect.bottom + 8;
    }
    menu.style.left = menuLeft + 'px';
    menu.style.top = menuTop + 'px';

    // 点击外部关闭菜单；监听器在关闭时统一解绑（hideFabMenu 是唯一出口）
    var closeHandler = function (e) {
      if (!menu.contains(e.target) && e.target !== fab) {
        hideFabMenu();
      }
    };
    activeMenu = { el: menu, closeHandler: closeHandler };
    // 延迟绑定，避免触发菜单的同一个 mousedown 立即关闭
    setTimeout(function () {
      if (activeMenu && activeMenu.el === menu) {
        document.addEventListener('mousedown', closeHandler, true);
      }
    }, 0);
  }

  /** 关闭菜单的唯一出口：移除 DOM 并解绑外部点击监听 */
  function hideFabMenu() {
    if (activeMenu) {
      document.removeEventListener('mousedown', activeMenu.closeHandler, true);
      if (activeMenu.el && activeMenu.el.parentNode) activeMenu.el.remove();
      activeMenu = null;
      return;
    }
    var existing = document.querySelector('.ai-fab-menu');
    if (existing) existing.remove();
  }

  function clampFabPos(x, y, w, h) {
    return {
      x: Math.max(4, Math.min(window.innerWidth - w - 4, x)),
      y: Math.max(4, Math.min(window.innerHeight - h - 4, y))
    };
  }

  function createFAB(config) {
    if (fabDismissed) return;
    var existingFab = document.querySelector('.ai-translate-fab');
    if (existingFab) return;

    var fab = document.createElement('div');
    fab.className = 'ai-translate-fab';
    // 「译」包一层便于玻璃主题做渐变字（软糖主题继承白色）
    fab.innerHTML = '<span class="ai-translate-fab-g">译</span>';
    fab.setAttribute('title', '选区翻译（悬停展开菜单，拖动移动位置）');
    themeAttr(fab);

    // 拖动 vs 点击判定
    var mouseDownX = 0, mouseDownY = 0, isDragging = false, moved = false;

    // 命名函数引用，便于 FAB 销毁时 removeEventListener（避免 listener 泄漏到 document）
    var onMouseMove = function (e) {
      if (!isDragging) return;
      var dx = e.clientX - mouseDownX;
      var dy = e.clientY - mouseDownY;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) moved = true;
      if (moved) {
        var rect = fab.getBoundingClientRect();
        var clamped = clampFabPos(e.clientX - rect.width / 2, e.clientY - rect.height / 2, rect.width, rect.height);
        fab.style.left = clamped.x + 'px';
        fab.style.top = clamped.y + 'px';
        fab.style.setProperty('right', 'auto', 'important');
        fab.style.setProperty('bottom', 'auto', 'important');
        fab.style.cursor = 'grabbing';
      }
    };

    var onMouseUp = function (e) {
      if (!isDragging) return;
      isDragging = false;
      fab.style.cursor = '';
      if (moved) {
        // 拖动结束时浏览器仍会补发 click：标记它，避免把拖动误判成"打开菜单"
        fabClickSuppressed = true;
        var rect = fab.getBoundingClientRect();
        chrome.storage.sync.set({ fabPos: { x: Math.round(rect.left), y: Math.round(rect.top) } });
        setTimeout(function () { fabClickSuppressed = false; }, 0);
      }
    };

    fab.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      if (e.target === closeBtn) return; // × 按钮自己处理
      // 开始拖动时隐藏菜单
      cancelFabMenuHide();
      hideFabMenu();
      mouseDownX = e.clientX;
      mouseDownY = e.clientY;
      isDragging = true;
      moved = false;
      e.preventDefault();
    });


    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);

    // 点击打开菜单（不再"鼠标路过就弹出"，避免盖住页面右下角内容）
    fab.addEventListener('click', function (e) {
      if (isDragging || fabClickSuppressed) return;
      // × 关闭键自己处理；capture 阶段的 stopPropagation 会阻止它的处理器执行
      if (e.target === closeBtn || (closeBtn.contains && closeBtn.contains(e.target))) return;
      e.stopPropagation();
      cancelFabMenuHide();
      if (document.querySelector('.ai-fab-menu')) {
        // 菜单是 hover 打开的就保留（首次点击不应表现为"没反应"）
        if (menuOpenedByHover) {
          menuOpenedByHover = false;
          return;
        }
        hideFabMenu();
        return;
      }
      showFabMenu(fab);
    }, true);
    // hover 仅在明显停留后提示，且不影响点击语义
    var hoverIntentTimer = null;
    fab.addEventListener('mouseenter', function () {
      if (isDragging || fabDismissed) return;
      if (document.querySelector('.ai-fab-menu')) return;
      cancelFabMenuHide();
      hoverIntentTimer = setTimeout(function () {
        hoverIntentTimer = null;
        if (isDragging || document.querySelector('.ai-fab-menu')) return;
        showFabMenu(fab);
        menuOpenedByHover = true;
      }, 600);
    });
    fab.addEventListener('mouseleave', function () {
      if (hoverIntentTimer !== null) {
        clearTimeout(hoverIntentTimer);
        hoverIntentTimer = null;
      }
      scheduleFabMenuHide();
    });
    // Esc 关闭菜单（键盘可用）
    fab._onEsc = function (e) {
      if (e.key === 'Escape' && document.querySelector('.ai-fab-menu')) {
        hideFabMenu();
      }
    };
    document.addEventListener('keydown', fab._onEsc, true);


    // FAB 销毁时移除全局 listener，避免泄漏
    fab._cleanupListeners = function () {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
    };

    var closeBtn = document.createElement('span');
    closeBtn.className = 'ai-translate-fab-close';
    closeBtn.textContent = '\u00D7';
    closeBtn.setAttribute('title', '隐藏此按钮（刷新后重新显示）');
    closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      fabDismissed = true;
      // 连带清理：菜单不能残留在页面上，事件监听器与 hover 定时器不能泄漏
      if (hoverIntentTimer !== null) {
        clearTimeout(hoverIntentTimer);
        hoverIntentTimer = null;
      }
      hideFabMenu();
      if (fab._cleanupListeners) fab._cleanupListeners();
      if (fab._onEsc) document.removeEventListener('keydown', fab._onEsc, true);
      fab.remove();
    });
    fab.appendChild(closeBtn);

    // 挂到 documentElement（html）而非 body：
    // PDF.js 的 #outerContainer 是 position:relative + width/height:100%，
    // 完全覆盖 body 且内部有大量高 z-index 元素（toolbar z-index:100000），
    // 会创建独立的 stacking context。FAB 挂到 body 时，即便 z-index:2147483646，
    // 也可能因 stacking context 层级问题被 #outerContainer 的子元素遮挡。
    // 挂到 documentElement 可避开 body 内所有 stacking context 干扰。
    document.documentElement.appendChild(fab);

    // 强制内联 z-index，确保盖过 PDF.js 所有元素（最高 z-index:100001）
    fab.style.setProperty('z-index', '2147483647', 'important');

    // 应用保存的位置（需在 append 后读取 offsetWidth/Height）
    if (config && config.fabPos && typeof config.fabPos.x === 'number') {
      var w = fab.offsetWidth, h = fab.offsetHeight;
      var clamped = clampFabPos(config.fabPos.x, config.fabPos.y, w, h);
      fab.style.left = clamped.x + 'px';
      fab.style.top = clamped.y + 'px';
      fab.style.setProperty('right', 'auto', 'important');
      fab.style.setProperty('bottom', 'auto', 'important');
    }

    debugLog(LOG_PREFIX, 'FAB created, appended to documentElement, display:', fab.style.display,
      'size:', fab.offsetWidth + 'x' + fab.offsetHeight,
      'pos:', fab.getBoundingClientRect().left + ',' + fab.getBoundingClientRect().top);
  }

  // ==================== 消息监听 ====================

  chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
    if (request.action === 'trigger-page-translate') {
      // 统一消息协议：扩展页广播核对（_targetTabId）/ 普通页直投由共享模块处理
      return MessageUtils.handleTabMessage(request, sender, sendResponse, function (sendResponse) {
        enterPickerMode();
        sendResponse({ success: true });
      });
    }
    if (request.action === 'trigger-page-translate-all') {
      return MessageUtils.handleTabMessage(request, sender, sendResponse, function (sendResponse) {
        if (isPdfViewerPage()) {
          // PDF 走文本层段落（无需 Vision/OCR）；扫描件会由 translatePdfVisiblePages 内部提示
          translatePdfVisiblePages();
          sendResponse({ success: true });
          return;
        }
        translateAllPage();
        sendResponse({ success: true });
      });
    }
    if (request.action === 'revert-page-translate') {
      return MessageUtils.handleTabMessage(request, sender, sendResponse, function (sendResponse) {
        revertAll();
        sendResponse({ success: true });
      });
    }
    if (request.action === 'clear-page-translate-cache') {
      return MessageUtils.handleTabMessage(request, sender, sendResponse, function (sendResponse) {
        // options 页「清除页面翻译缓存」按钮：DOM 还原 + 清空整个共享翻译缓存
        revertAll();
        TranslationCache.clear();
        sendResponse({ success: true });
      });
    }
    return false;
  });

  // ==================== 初始化 ====================

  function init() {
    if (!document.body) {
      setTimeout(init, 100);
      return;
    }
    // 检测当前是否为 PDF viewer 页面
    // PDF viewer 是图片选区翻译的主要场景，即使 showPageTranslateFab=false 也强制显示 FAB
    var isPdfViewer = location.protocol === 'chrome-extension:' &&
                      location.pathname.toLowerCase().indexOf('pdf-viewer.html') !== -1;

    // PDF viewer 页面给 body 加 overflow:hidden，防止出现双滚动条
    // （PDF.js viewer 的 #viewerContainer 自身有滚动，body 不应再滚动）
    if (isPdfViewer) {
      document.body.style.overflow = 'hidden';
      debugLog(LOG_PREFIX, 'PDF viewer detected, body overflow set to hidden');
    }

    window.loadConfig().then(function (config) {
      uiTheme = normalizeTheme(config && config.uiTheme);
      Toast.setTheme(uiTheme);
      if (config.showPageTranslateFab || isPdfViewer) {
        // PDF viewer 中延迟创建 FAB，等 PDF.js 完全渲染
        // （PDF.js 可能动态修改 DOM，延迟可避免 FAB 被覆盖）
        if (isPdfViewer) {
          setTimeout(function () {
            createFAB(config);
            debugLog(LOG_PREFIX, 'FAB created (delayed for PDF viewer)');
          }, 1000);
        } else {
          createFAB(config);
          debugLog(LOG_PREFIX, 'Initialized with FAB');
        }
      } else {
        debugLog(LOG_PREFIX, 'FAB disabled by config');
      }
    }).catch(function (err) {
      console.error(LOG_PREFIX, 'Init failed:', err);
    });
  }

  // 缓存键维度的目标语言/模式同步由 CacheContext 模块内部订阅（storage.onChanged）完成

  // UI 主题切换：设置页改 uiTheme 后，已存在的 FAB/菜单/译文块即时换肤
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'sync' || !changes.uiTheme) return;
      uiTheme = normalizeTheme(changes.uiTheme.newValue);
      Toast.setTheme(uiTheme);
      syncThemeToExisting();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }


  debugLog(LOG_PREFIX, 'Script loaded');
})();
