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
  // 正文块标签（不含可作布局外壳的 DIV）：用于判断容器里是否承载真正的正文结构
  var CONTENT_BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, pre, summary';
  // 正文根容器：只认语义正文标签，不依赖 GitHub 当前类名。
  // 真实 GitHub 的 <main> 包住全局导航、页签栏、文件列表与侧栏，不能用 main/[role=main]，
  // 否则空白吸附会跨出 README 正文去框侧栏或文件列表。选区候选块不得跨出该容器。
  var CONTENT_ROOT_SELECTOR = 'article, [role="article"]';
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
  var NON_CONTENT_ANCESTOR_SELECTOR = '[data-component="Tooltip"], [role="tooltip"], [aria-hidden="true"], [hidden]';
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
    // 类名类只能看元素自身（见选择器定义处的说明）；唯一豁免是「包着正文根容器的
    // clipboard 包装 div」（GitHub README 外层包装），它里面是完整正文而非控件附属文本。
    // 不能只凭含任意正文块放行，否则 class=tooltip / sr-only 的容器自身会重新成为候选。
    if (el.matches(NON_CONTENT_SELF_SELECTOR)) {
      var isClipboardWrapper = el.matches('[class*="clipboard"]') &&
        !!(el.querySelector && el.querySelector(CONTENT_ROOT_SELECTOR));
      if (!isClipboardWrapper) return true;
    }
    // 被交互控件 aria-labelledby / aria-describedby 引用的元素是控件附属文本
    if (isReferencedByInteractiveControl(el)) return true;
    var style = window.getComputedStyle(el);
    // 隐藏子树（display:none / visibility:hidden / opacity:0）也不参与正文提取
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return true;
    if (parseFloat(style.opacity) === 0) return true;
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
   * 是否被交互控件通过 aria-labelledby / aria-describedby 引用
   *
   * GitHub 复制按钮的 tooltip 就是一个被 <button aria-labelledby="…"> 引用的兄弟 <span>；
   * 它未必总有 aria-hidden/role=tooltip，但按无障碍语义仍是控件附属文本，不能当正文翻译。
   * 正文容器（.markdown-body）里的 <a> 是正文链接，不算控制引用方（沿用 isInsideRenderedDoc 规则）。
   */
  function isReferencedByInteractiveControl(el) {
    if (!el || el.nodeType !== 1) return false;
    var id = el.getAttribute && el.getAttribute('id');
    if (!id) return false;
    var root = el.ownerDocument || document;
    var escaped = typeof CSS !== 'undefined' && CSS.escape
      ? CSS.escape(id)
      : String(id).replace(/["\\]/g, '\\$&');
    var refs = root.querySelectorAll(
      '[aria-labelledby~="' + escaped + '"], [aria-describedby~="' + escaped + '"]'
    );
    for (var i = 0; i < refs.length; i++) {
      var ref = refs[i];
      if (ref === el) continue;
      if (!ref.matches(INTERACTIVE_SELECTOR)) continue;
      if (ref.tagName === 'A' && isInsideRenderedDoc(ref)) continue;
      return true;
    }
    return false;
  }

  /** 元素是否处于交互控件内（正文容器内的 <a> 是正文链接，放行） */
  function isInsideInteractiveControl(el) {
    if (!el || !el.closest) return false;
    var interactive = el.closest(INTERACTIVE_SELECTOR);
    if (!interactive) return false;
    if (interactive.tagName === 'A' && isInsideRenderedDoc(interactive)) return false;
    return true;
  }

  /**
   * 按子树判断控件附属文本：文本提取每进入一个子节点都要过这一层，
   * 跳过交互控件内部以及 isNonContentText 覆盖的 tooltip / sr-only / aria-hidden / 引用元素 / 隐藏子树。
   */
  function isNonContentSubtree(el) {
    if (!el || el.nodeType !== 1) return false;
    if (isInsideInteractiveControl(el)) return true;
    return isNonContentText(el);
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

  // 最近一次响应带回的**实际生效模式**：偏好本地但页面不可注入（PDF/扩展页）时后台会
  // 执行期转远程，缓存必须按实际引擎记账；读写路径都用这一个维度（空串 = 未知，按配置推导）
  var pageActualMode = '';

  function recordResponseMode(mode) {
    if (mode === TRANSLATION_MODE.LOCAL || mode === TRANSLATION_MODE.REMOTE) {
      pageActualMode = mode;
    }
  }

  function translateSingle(text) {
    return chrome.runtime.sendMessage({
      action: 'translate',
      text: text
    }).then(function (response) {
      if (!response || response.success === false) {
        throw new Error(response ? response.error : '翻译请求无响应');
      }
      recordResponseMode(response.mode);
      // 模式随请求带回：缓存上下文按实际生效引擎记账（见 translateSingleBlock）
      return { translation: response.translation, mode: response.mode || '' };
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
    var mode = '';
    for (var i = 0; i < chunks.length; i++) {
      var part = await translateSingle(chunks[i]);
      results.push(part.translation);
      if (part.mode) mode = part.mode;
    }
    // 用空格拼接译文：英→英/英→法等非中文目标语言需要保留句间分隔；
    // 中文目标语言下译文本身的标点已含句号，多余空格不影响阅读
    return { translation: results.join(' '), mode: mode };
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
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      // 按子树跳过交互控件与控件附属文本（tooltip / sr-only / aria-hidden / 引用元素 / 隐藏子树）
      if (isNonContentSubtree(node)) return;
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
  async function translateSingleBlock(blockEl, options) {
    // <code> 内容占位（保持原样不翻译）；缓存键/值均为占位符形态，还原只发生在渲染
    var built = buildTranslatableText(blockEl);
    var text = built.text;
    if (text.length < MIN_TEXT_LENGTH) return;
    // 代码块不翻译；选区点击单块时放行「只含行内代码的单元格/段落」，
    // 整页批量收集仍由 collectLeafTextBlocks 的 isCodeBlock 规则跳过代码块
    if (!(options && options.allowInlineCode) && isCodeBlock(blockEl)) return;
    // 防止并发重复翻译：标记 pending 状态
    // findPickable / collectLeafTextBlocks 会跳过 data-ai-translated 的块，
    // 但属性是在 insertTranslation 才设置的——API 请求期间用户可能再次进
    // picker 模式点同一块，触发重复 API 调用。这里用 'pending' 占位
    if (blockEl.hasAttribute('data-ai-translated')) return;

    // #78 预取命中：结果已在内存缓存里 → 同步插入（不出「正在翻译」骨架、绝不重复请求）；
    // 点击是用户真实读取：读取动作会把预取条目提升为正式缓存条目（落盘），<code> 占位符照常还原
    var prefetched = blockCache.getCache(text, { mode: pageActualMode || undefined });
    if (prefetched !== undefined) {
      insertTranslation(blockEl, CodeFragments.restore(prefetched, built.fragments));
      return;
    }

    blockEl.setAttribute('data-ai-translated', 'pending');
    // 并发表面：只读取当前代，不推进（否则并发的块会互相作废）
    var token = pageGeneration.epoch();

    try {
      // 查询顺序 LRU → IndexedDB → API → 回填，由缓存上下文模块单点实现。
      // 代际校验放在取数回调内：过期结果不进入缓存（缓存模块只在 fetchFn 成功时回填）
      var translation = await blockCache.withCache(text, function () {
        // 用户真实请求也计入全页预算（整页 5 路 + 预取 2 路不得变成 7 路）；
        // 与选区预取共用同一个限流器，用户请求优先占槽
        return pickerPrefetchLimiter.run(function () {
          return translateWithSplitting(text).then(function (value) {
            if (!pageGeneration.isCurrent(token)) {
              throw new Error('STALE_TRANSLATION');
            }
            // 带出实际生效模式：执行期降级时缓存不能记在偏好模式下
            return { value: value.translation, mode: value.mode };
          });
        }, { user: true });
      }, { mode: pageActualMode || undefined });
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

  // ==================== 选段模式预取（#78） ====================
  // 进入选段模式时，首屏内、光标附近真正会被点的通常只有几个短块：提前翻 ≤3 个，
  // 用户点哪个都快。门槛/门控沿用 #77 的 PrefetchPolicy（码点 ≤100、只认*实际生效*的
  // 远程模式），并发预算取全页共享限流器（预取最多两路，用户真实请求优先）。

  /**
   * 候选排序（纯几何）：先丢掉与视口无交集的块（首屏之外不预取），再按
   * 「光标附近优先、其余自上而下」排序。等距时按文档顺序，避免同一屏内排序抖动。
   *
   * @param {Array<{order:number,left:number,top:number,right:number,bottom:number}>} candidates
   *        order = 文档顺序（自上而下、同一行从左到右）
   * @param {{x:number,y:number}|null} cursor 视口坐标；未知时为 null（退化为自上而下）
   * @param {{width:number,height:number}} viewport
   * @returns {Array} 新数组（不改入参）
   */
  function rankPickerPrefetchCandidates(candidates, cursor, viewport) {
    var width = (viewport && viewport.width) || 0;
    var height = (viewport && viewport.height) || 0;
    var hasCursor = !!(cursor && typeof cursor.x === 'number' && typeof cursor.y === 'number');
    var decorated = [];
    var list = candidates || [];
    for (var i = 0; i < list.length; i++) {
      var candidate = list[i];
      if (!candidate) continue;
      // 与视口有交集才算首屏内（滚出屏幕的块不预取）
      if (candidate.right <= 0 || candidate.left >= width) continue;
      if (candidate.bottom <= 0 || candidate.top >= height) continue;
      var distance = 0;
      if (hasCursor) {
        // 点到矩形的距离：光标落在块内即 0
        var dx = Math.max(candidate.left - cursor.x, 0, cursor.x - candidate.right);
        var dy = Math.max(candidate.top - cursor.y, 0, cursor.y - candidate.bottom);
        distance = dx * dx + dy * dy;
      }
      decorated.push({ candidate: candidate, distance: distance, order: candidate.order || 0 });
    }
    decorated.sort(function (a, b) {
      if (a.distance !== b.distance) return a.distance - b.distance;
      return a.order - b.order;
    });
    return decorated.map(function (entry) { return entry.candidate; });
  }

  /**
   * 预取门控：开关 + **实际生效**模式 + 门槛，单点交给 PrefetchPolicy.decide
   * （与 #77 选区预取同一套判断，不在这里另写一份规则）。
   *
   * 「实际生效」必须用 config.js 的 getEffectiveMode：用户选了远程但没配 Key 时
   * 后台实际跑本地，那种情况下预取是负收益。config.js 未加载时不预取（绝不自行推断模式）。
   *
   * @param {string} text 与点击路径完全相同的可翻译文本（含 [[cN]] 占位符）
   * @param {string[]|null} codeFragments 占位符对应的代码片段（按实际长度计入门槛）
   * @param {Object} config 配置快照（含 translationMode / apiKey / prefetchTranslation）
   * @returns {{prefetch: boolean, reason: string}}
   */
  function decidePickerPrefetch(text, codeFragments, config) {
    var mode = TRANSLATION_MODE.LOCAL;
    try {
      if (typeof getEffectiveMode === 'function') {
        mode = getEffectiveMode(config) || TRANSLATION_MODE.LOCAL;
      }
    } catch (e) {
      mode = TRANSLATION_MODE.LOCAL;
    }
    return PrefetchPolicy.decide({
      enabled: !!(config && config.prefetchTranslation !== false),
      mode: mode,
      text: text,
      codeFragments: codeFragments || undefined
    });
  }

  /** 一次进入选段模式最多预取几个块（spec #72 决策 13） */
  var PICKER_PREFETCH_MAX = 3;

  /**
   * 预取编排（依赖全注入：node 里可直接测编排行为）。
   *
   * 三件事：
   *  1. prefetch(candidates, pageKey)：按给定顺序取**最多 3 个**过门槛的候选发预取；
   *     同一页同一段文本不重复外发（再次进入模式不会再烧一次配额）。
   *  2. adopt(texts)：用户点了某段文本 → 领取它的预取，排队中的提到队首；
   *     被接管的预取不会被随后的退出取消（结果留给真实请求，绝不重复发请求）。
   *  3. cancelAll() / cancelPage(pageKey)：退出模式 / PDF 翻页时**真正中止**在途 fetch
   *     （取消能力来自长连接的 cancel；排队中的则不再发车）。
   *
   * @param {{cache: Object, limiter: Object, decide: Function, request: Function}} deps
   *        cache: CacheContext 形状（withCache(text, fetchFn, {memoryOnly:true})）
   *        limiter: PrefetchPolicy 限流器形状（run(fn, {key}) / bump(key)）
   *        decide(text, codeFragments) -> {prefetch, reason}
   *        request(text) -> {promise, cancel}（长连接请求，cancel 会让后台中止 fetch）
   */
  function createPickerPrefetcher(deps) {
    // 默认 3 与 PICKER_PREFETCH_MAX 同义；调用方显式传入常量，编排逻辑本身不依赖外部全局
    // （单测按函数名截取源码后独立执行，不能引用 page-translate.js 的闭包变量）
    var max = typeof deps.max === 'number' && deps.max > 0 ? deps.max : 3;
    var slots = [];    // 在途/排队中的预取句柄
    var taken = {};    // 已预取（或正在预取）的「页 + 文本」，避免重复外发

    function dedupeKey(pageKey, text) {
      return String(pageKey) + '\u0000' + String(text);
    }

    function cancelledError() {
      var err = new Error('预取已取消');
      err.cancelled = true;
      return err;
    }

    function start(candidate, pageKey) {
      var state = { cancelled: false, request: null };
      var promise = deps.cache.withCache(candidate.text, function () {
        return deps.limiter.run(function () {
          // 排队期间已被取消：不发车（不白烧配额）
          if (state.cancelled) throw cancelledError();
          state.request = deps.request(candidate.text);
          return state.request.promise.then(function (response) {
            if (!response || !response.translation) throw new Error('翻译结果为空');
            // 带出实际生效模式：预取产物同样按实际引擎记账
            return { value: response.translation, mode: response.mode || '' };
          });
        }, { key: candidate.text });
      }, { memoryOnly: true });
      // 预取失败完全静默：不提示、不写错误态、不打印用户文本
      promise.catch(function () {});
      return {
        text: candidate.text,
        pageKey: pageKey,
        promise: promise,
        adopted: false,
        cancel: function () {
          if (state.cancelled) return;
          state.cancelled = true;
          if (state.request) {
            if (typeof state.request.cancel === 'function') state.request.cancel();
            return;
          }
          // 还在限流器队列里（没发车）：同步作废缓存上下文登记的在途条目。
          // 否则随后对同一段文本的真实点击会接续这条注定抛 cancelled 的在途 Promise，
          // 只收到「翻译已取消」而静默失败。
          if (deps.cache && typeof deps.cache.forgetInFlight === 'function') {
            deps.cache.forgetInFlight(candidate.text);
          }
        }
      };
    }

    /**
     * 对一批候选发起预取（候选应已按「光标附近优先、其余自上而下」排好）。
     * @returns {number} 实际发起的预取数量（≤max）
     */
    function prefetch(candidates, pageKey) {
      var started = 0;
      var list = candidates || [];
      for (var i = 0; i < list.length && started < max; i++) {
        var candidate = list[i];
        if (!candidate || typeof candidate.text !== 'string' || !candidate.text) continue;
        var id = dedupeKey(pageKey, candidate.text);
        if (taken[id]) continue;
        if (!deps.decide(candidate.text, candidate.codeFragments).prefetch) continue;
        started++;
        var handle = start(candidate, pageKey);
        taken[id] = handle;
        slots.push(handle);
        // 只有成功才永久去重：取消/失败释放记录，用户再次进入模式仍可预取同一段
        // （旧一轮的迟到结算不得删掉新一轮的记录 —— 凭据按句柄比对）。
        // IIFE 固定本轮 id/handle：var 只有函数作用域，闭包会串到最后一轮。
        (function (entryId, entryHandle) {
          entryHandle.promise.then(function () {
            // 成功：保留 taken，第二次读取才不会把未点击的结果提升落盘
          }, function () {
            if (taken[entryId] === entryHandle) delete taken[entryId];
          });
        })(id, handle);
      }
      return started;
    }

    /**
     * 用户点了某段文本：领取它的预取（不取消，交给真实请求复用），排队中的提到队首。
     * @param {string[]} texts
     * @returns {number} 被接管的预取数量
     */
    function adopt(texts) {
      var wanted = {};
      (texts || []).forEach(function (text) {
        if (typeof text === 'string') wanted[text] = true;
      });
      var adopted = 0;
      slots.forEach(function (handle) {
        if (!wanted[handle.text]) return;
        handle.adopted = true;
        adopted++;
        if (deps.limiter && typeof deps.limiter.bump === 'function') {
          deps.limiter.bump(handle.text);
        }
      });
      return adopted;
    }

    /** 退出选段模式：中止全部在途预取（被点击接管的除外），排队中的不再发车 */
    function cancelAll() {
      var handles = slots;
      slots = [];
      handles.forEach(function (handle) {
        if (handle.adopted) return;
        delete taken[dedupeKey(handle.pageKey, handle.text)];
        handle.cancel();
      });
    }

    /** PDF 翻页：只放弃上一页的预取，新页不受影响（被点击接管的同样除外） */
    function cancelPage(pageKey) {
      var keep = [];
      slots.forEach(function (handle) {
        if (handle.pageKey !== pageKey || handle.adopted) {
          keep.push(handle);
          return;
        }
        delete taken[dedupeKey(handle.pageKey, handle.text)];
        handle.cancel();
      });
      slots = keep;
    }

    return {
      prefetch: prefetch,
      adopt: adopt,
      cancelAll: cancelAll,
      cancelPage: cancelPage
    };
  }

  // ---- 页面侧的预取接线 ----
  // 并发预算：取全页共享限流器（与 content.js 的选区预取共用 2 路；预取绝不单独开池）
  var pickerPrefetchLimiter = PrefetchPolicy.getSharedLimiter();
  var pickerPrefetcher = null;        // createPickerPrefetcher 实例（惰性创建）
  var pickerPrefetchConfig = null;    // 进入模式时读到的配置快照（门控用）
  var pickerPrefetchPage = null;      // 当前预取的页（HTML 固定 'html'；PDF 为 'pdf:N'）
  var pickerCursor = null;            // 最近一次指针位置（视口坐标）
  var pdfPageWatchEl = null;          // PDF 翻页监听的滚动容器
  var pdfPageWatchTimer = null;       // 翻页防抖

  // 进入选段模式时并没有 mousemove 事件，用进入前最近的一次指针位置判断「光标附近」
  document.addEventListener('mousemove', function (e) {
    pickerCursor = { x: e.clientX, y: e.clientY };
  }, { capture: true, passive: true });

  /**
   * 预取请求：复用 content.js 已经建好的长连接（window.__aiTranslatorStreamClient），
   * 不是一次性 sendMessage，也不另开第二条端口——只有长连接的 request() 给出
   * { promise, cancel }，退出模式/翻页时后台能真正中止 fetch；共享同一条连接还保证
   * 预取与弹窗请求共用后台在途表与中止语义。
   */
  function pickerPrefetchRequest(text) {
    var client = window.__aiTranslatorStreamClient;
    if (!client || typeof client.request !== 'function') {
      // content.js 尚未就绪（加载顺序异常）：这次预取直接失败，绝不另建连接。
      // 预取失败完全静默，用户点击仍走一次性通道，不影响翻译本身。
      throw new Error('翻译长连接未就绪');
    }
    var handle = client.request(text, {});
    return {
      promise: handle.promise.then(function (response) {
        if (response && response.mode) recordResponseMode(response.mode);
        return response;
      }),
      cancel: handle.cancel
    };
  }

  /** 预取编排器（依赖注入：缓存上下文、共享限流器、门控、长连接请求） */
  function getPickerPrefetcher() {
    if (!pickerPrefetcher) {
      pickerPrefetcher = createPickerPrefetcher({
        cache: blockCache,
        limiter: pickerPrefetchLimiter,
        max: PICKER_PREFETCH_MAX,
        decide: function (text, codeFragments) {
          return decidePickerPrefetch(text, codeFragments, pickerPrefetchConfig);
        },
        request: pickerPrefetchRequest
      });
    }
    return pickerPrefetcher;
  }

  /**
   * HTML 候选：复用整页/批量用的 collectLeafTextBlocks（可见性、交互元素、代码块、
   * 折叠、已翻译、控件附属文本等过滤全都在这一处），再按视口 + 光标排序。
   * 文本来自与点击路径完全相同的 buildTranslatableText → 缓存键一致，点击才能命中。
   */
  function collectPickerPrefetchCandidates() {
    var blocks = collectLeafTextBlocks(document.body);
    var candidates = [];
    var viewportWidth = window.innerWidth;
    var viewportHeight = window.innerHeight;
    for (var i = 0; i < blocks.length; i++) {
      var rect = blocks[i].getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      // 视口外的块先跳过：长页面上不必为它们构造文本（排序还会再判一次）
      if (rect.right <= 0 || rect.left >= viewportWidth) continue;
      if (rect.bottom <= 0 || rect.top >= viewportHeight) continue;
      var built = buildTranslatableText(blocks[i]);
      candidates.push({
        order: candidates.length,
        left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
        text: built.text,
        codeFragments: built.fragments
      });
    }
    return rankPickerPrefetchCandidates(candidates, pickerCursor, {
      width: viewportWidth,
      height: viewportHeight
    });
  }

  /**
   * PDF 候选：只取**当前页**的段落模型（点击命中的 para.text 就是这把缓存键）。
   * 密集表格单元这类「不值得原位翻译」的碎片不预取（用户点了仍然照常翻译）。
   */
  function collectPdfPickerPrefetchCandidates(pageEl) {
    var candidates = [];
    if (!pageEl) return candidates;
    var paras = collectPdfParagraphs(pageEl);
    var pageRect = pageEl.getBoundingClientRect();
    for (var i = 0; i < paras.length; i++) {
      var para = paras[i];
      if (!para || !para.text || para.text.trim().length < MIN_TEXT_LENGTH) continue;
      if (!isTranslatablePdfBlock(para)) continue;
      candidates.push({
        order: candidates.length,
        left: pageRect.left + para.left, top: pageRect.top + para.top,
        right: pageRect.left + para.right, bottom: pageRect.top + para.bottom,
        text: para.text,
        codeFragments: null
      });
    }
    return rankPickerPrefetchCandidates(candidates, pickerCursor, {
      width: window.innerWidth,
      height: window.innerHeight
    });
  }

  /**
   * PDF 当前页：光标所在页优先，否则取视口内可见面积最大的一页。
   * 只看一页——进入模式时不预取别的页。
   */
  function currentPdfPage() {
    var pages = [].slice.call(document.querySelectorAll('#viewerContainer .page, .pdfViewer .page'));
    if (!pages.length) return null;
    var best = null;
    var bestVisible = 0;
    for (var i = 0; i < pages.length; i++) {
      var rect = pages[i].getBoundingClientRect();
      var visibleY = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
      var visibleX = Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0);
      if (visibleY <= 0 || visibleX <= 0) continue;
      // 光标落在这页上：就是当前页
      if (pickerCursor && pickerCursor.x >= rect.left && pickerCursor.x <= rect.right &&
          pickerCursor.y >= rect.top && pickerCursor.y <= rect.bottom) {
        return pages[i];
      }
      if (visibleY > bestVisible) {
        bestVisible = visibleY;
        best = pages[i];
      }
    }
    return best;
  }

  /** 页标识：PDF.js 的 data-page-number 优先，其次文档顺序 */
  function pdfPageKey(pageEl) {
    var number = pageEl.getAttribute('data-page-number');
    if (number) return 'pdf:' + number;
    var pages = [].slice.call(document.querySelectorAll('#viewerContainer .page, .pdfViewer .page'));
    return 'pdf:' + (pages.indexOf(pageEl) + 1);
  }

  /** 对某一页发起预取（进入模式与 PDF 翻页共用同一条路径） */
  function prefetchPickerPage(pageEl, pageKey) {
    // 页变了：先放弃旧页在途的预取（真正中止 fetch，不等它跑完）
    if (pickerPrefetchPage !== null && pickerPrefetchPage !== pageKey && pickerPrefetcher) {
      pickerPrefetcher.cancelPage(pickerPrefetchPage);
    }
    pickerPrefetchPage = pageKey;
    getPickerPrefetcher().prefetch(collectPdfPickerPrefetchCandidates(pageEl), pageKey);
  }

  /**
   * 进入选段模式即预取：首屏内、光标附近最多 3 个短块。
   * 门控（开关 + 实际生效的远程模式 + ≤100 码点）单点在 decidePickerPrefetch 里判定；
   * 任何失败都完全静默，不影响 picker 的进入、点选与译文插入。
   */
  function startPickerPrefetch() {
    pickerPrefetchPage = null;
    bindPdfPageWatch();
    window.loadConfig().then(function (config) {
      // 配置异步到达：期间已退出选段模式就不再发车
      if (!pickerActive) return;
      pickerPrefetchConfig = config || {};
      if (isPdfViewerPage()) {
        var pageEl = currentPdfPage();
        if (!pageEl) return;
        prefetchPickerPage(pageEl, pdfPageKey(pageEl));
        return;
      }
      pickerPrefetchPage = 'html';
      getPickerPrefetcher().prefetch(collectPickerPrefetchCandidates(), 'html');
    }).catch(function () {
      // 预取失败（含配置读取失败）完全静默：只有用户主动发起的请求失败才提示
    });
  }

  /** 退出选段模式（Esc / 取消 / 还原 / 点击完成）：中止全部在途预取 */
  function stopPickerPrefetch() {
    if (pickerPrefetcher) pickerPrefetcher.cancelAll();
    pickerPrefetchPage = null;
    unbindPdfPageWatch();
  }

  /** 用户点了某段文本：领取它的预取，退出模式就不会把这次请求掐掉 */
  function adoptPickerPrefetchTexts(texts) {
    if (!pickerPrefetcher) return;
    pickerPrefetcher.adopt(texts || []);
  }

  /** 点击的是块（可能是容器）：接管这一块（或它的全部叶子块）的预取 */
  function adoptPickerPrefetch(blockEl) {
    if (!pickerPrefetcher || !blockEl) return;
    var texts = [];
    if (isLeafTextBlock(blockEl)) {
      texts.push(buildTranslatableText(blockEl).text);
    } else {
      collectLeafTextBlocks(blockEl).forEach(function (el) {
        texts.push(buildTranslatableText(el).text);
      });
    }
    adoptPickerPrefetchTexts(texts);
  }

  /** PDF 翻页监听：只监听当前文档的滚动容器（滚动/缩放都会改变「当前页」） */
  function bindPdfPageWatch() {
    if (!isPdfViewerPage() || pdfPageWatchEl) return;
    var container = document.getElementById('viewerContainer');
    if (!container) return;
    pdfPageWatchEl = container;
    container.addEventListener('scroll', onPdfPageChange, { capture: true, passive: true });
    window.addEventListener('resize', onPdfPageChange);
  }

  function unbindPdfPageWatch() {
    if (pdfPageWatchTimer !== null) {
      clearTimeout(pdfPageWatchTimer);
      pdfPageWatchTimer = null;
    }
    if (!pdfPageWatchEl) return;
    pdfPageWatchEl.removeEventListener('scroll', onPdfPageChange, true);
    pdfPageWatchEl = null;
    window.removeEventListener('resize', onPdfPageChange);
  }

  /**
   * PDF 翻页/换页：放弃上一页在途的预取（后台真正中止 fetch，不等它跑完），
   * 新页按同一规则重新取 ≤3 块。同一页内滚动不产生任何请求（防抖后 key 不变）。
   */
  function onPdfPageChange() {
    if (!pickerActive || !isPdfViewerPage()) return;
    if (pdfPageWatchTimer !== null) clearTimeout(pdfPageWatchTimer);
    pdfPageWatchTimer = setTimeout(function () {
      pdfPageWatchTimer = null;
      if (!pickerActive) return;
      // 配置还没读到：进入模式那次加载会预取当时的当前页
      if (!pickerPrefetchConfig) return;
      var pageEl = currentPdfPage();
      if (!pageEl) return;
      var pageKey = pdfPageKey(pageEl);
      if (pageKey === pickerPrefetchPage) return;
      prefetchPickerPage(pageEl, pageKey);
    }, 180);
  }

  // ==================== 选区模式 ====================

  var pickerActive = false;
  var currentPick = null;
  var overlay = null;
  var savedUserSelect = null;
  var lastMoveTime = 0;
  var pickerMoveTimer = null;
  var pendingPickerMove = null;

  function enterPickerMode() {
    if (pickerActive) return;
    pickerActive = true;
    if (pickerMoveTimer !== null) {
      clearTimeout(pickerMoveTimer);
      pickerMoveTimer = null;
    }
    pendingPickerMove = null;
    lastMoveTime = 0;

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
    // 进入即预取：首屏内、光标附近最多 3 个短块（失败静默，不影响点选）
    startPickerPrefetch();
  }

  function exitPickerMode() {
    if (!pickerActive) return;
    pickerActive = false;
    currentPick = null;
    currentPdfPara = null;
    if (pickerMoveTimer !== null) {
      clearTimeout(pickerMoveTimer);
      pickerMoveTimer = null;
    }
    pendingPickerMove = null;

    document.removeEventListener('mousemove', onPickerMove, true);
    document.removeEventListener('click', onPickerClick, true);
    document.removeEventListener('keydown', onPickerKeyDown, true);
    document.removeEventListener('mousedown', onPickerMouseDown, true);

    if (overlay) {
      overlay.remove();
      overlay = null;
    }
    document.body.style.userSelect = savedUserSelect || '';
    // 退出即取消：在途预取真正中止（点击接管的那些由请求方继续）
    stopPickerPrefetch();
    debugLog(LOG_PREFIX, 'Picker mode exited');
  }

  /** 最近的正文根容器（不跨出它去选页签栏/导航/整张卡片） */
  function getContentRoot(el) {
    if (!el || !el.closest) return null;
    return el.closest(CONTENT_ROOT_SELECTOR);
  }

  /**
   * 直接命中外层布局容器（如带 clipboard 类名的 README 包装 div）时，
   * 取它包着的正文根容器（选最内层可见的那个），后续只在正文根内吸附。
   */
  function getNestedContentRoot(el) {
    if (!el || !el.querySelector || el === document.body || el === document.documentElement) return null;
    var roots = el.querySelectorAll(CONTENT_ROOT_SELECTOR);
    if (!roots.length) return null;
    var best = null;
    for (var i = 0; i < roots.length; i++) {
      var root = roots[i];
      if (!isVisible(root)) continue;
      if (!best || best.contains(root)) best = root;
    }
    return best;
  }

  /**
   * 布局外壳 DIV：内部包着正文根容器或不止一个正文块（整张卡片/表格包装等），
   * 不能当作候选块，否则悬停会在卡片/外壳上出框。
   */
  function isLayoutShell(el) {
    if (!el || el.tagName !== 'DIV') return false;
    if (el.querySelector && el.querySelector(CONTENT_ROOT_SELECTOR)) return true;
    var blocks = el.querySelectorAll ? el.querySelectorAll(CONTENT_BLOCK_SELECTOR) : null;
    return !!(blocks && blocks.length > 1);
  }

  /**
   * 代码块（<pre> 或包含 <pre> 的容器）不可选；
   * 只含行内 <code> 的表格单元格/段落属于正文，交给选区翻译框住。
   */
  function isPickerCodeBlock(el) {
    if (!el) return false;
    if (el.tagName === 'PRE' || el.tagName === 'CODE') return true;
    return !!(el.querySelector && el.querySelector('pre'));
  }

  /** 单个节点是否满足选区候选块条件（与 findPickable 的向上查找规则一致） */
  function isPickerCandidate(node) {
    return PICKABLE_TAGS.indexOf(node.tagName) !== -1 &&
      isVisible(node) &&
      !isNonContentText(node) &&
      !isInsideInteractiveControl(node) &&
      !node.closest('.ai-translation') &&
      !node.hasAttribute('data-ai-translated') &&
      !isPickerCodeBlock(node) &&
      !isLayoutShell(node) &&
      buildTranslatableText(node).text.length >= MIN_TEXT_LENGTH &&
      (!node.closest('details:not([open])') || node.closest('summary'));
  }

  /** 点到矩形的最短距离平方（落在矩形内为 0） */
  function pickerDistanceToRect(x, y, rect) {
    var dx = Math.max(rect.left - x, 0, x - rect.right);
    var dy = Math.max(rect.top - y, 0, y - rect.bottom);
    return dx * dx + dy * dy;
  }

  /**
   * 正文根容器内的空白/内边距吸附：在容器内找离光标最近的叶子候选块。
   * 只在该容器内查找，天然不会吸附到页签栏、控件外壳或外层卡片。
   */
  function findNearestPickerCandidate(root, clientX, clientY) {
    if (!root || !root.querySelectorAll) return null;
    var nodes = root.querySelectorAll(PICKABLE_SELECTOR);
    var candidates = [];
    for (var i = 0; i < nodes.length; i++) {
      if (isPickerCandidate(nodes[i])) candidates.push(nodes[i]);
    }
    // 只把叶子候选块当作吸附目标：包着子块的布局 DIV 不参与
    var leaves = [];
    for (var j = 0; j < candidates.length; j++) {
      var containsOther = false;
      for (var k = 0; k < candidates.length; k++) {
        if (k !== j && candidates[j].contains(candidates[k])) {
          containsOther = true;
          break;
        }
      }
      if (!containsOther) leaves.push(candidates[j]);
    }
    var pool = leaves.length ? leaves : candidates;
    var best = null;
    var bestDist = Infinity;
    for (var m = 0; m < pool.length; m++) {
      var rect = pool[m].getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      var dist = pickerDistanceToRect(clientX, clientY, rect);
      if (dist < bestDist) {
        bestDist = dist;
        best = pool[m];
      }
    }
    return best;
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
    // 代码块里的文字不参与选区翻译（行内 code 不在 pre 内，仍可框住所在块）
    if (el.closest('pre')) return null;
    // 排除交互元素内部（渲染文档正文里的链接除外——那是正文文字，不是导航/按钮）
    if (isInsideInteractiveControl(el)) return null;
    // 排除无障碍/提示文本（复制按钮的 tooltip、sr-only 标签）
    if (isNonContentText(el)) return null;

    // 正文根容器：候选块不得跨出它；命中包着正文根的外层容器时在正文根内吸附
    var contentRoot = getContentRoot(el);
    var insideRoot = !!contentRoot;
    var rootForSnap = contentRoot;
    if (!rootForSnap) rootForSnap = getNestedContentRoot(el);
    if (!insideRoot && rootForSnap) {
      return findNearestPickerCandidate(rootForSnap, clientX, clientY);
    }

    // 向上找最近的候选块
    var node = el;
    while (node && node !== document.body) {
      // 走到正文根容器即停止：根容器本身不算候选块，交给下方吸附
      if (rootForSnap && node === rootForSnap) break;
      if (PICKABLE_TAGS.indexOf(node.tagName) !== -1 &&
          isVisible(node) &&
          !isNonContentText(node) &&
          !isInsideInteractiveControl(node) &&
          !node.closest('.ai-translation') &&
          !node.hasAttribute('data-ai-translated') &&
          !isPickerCodeBlock(node) &&
          !isLayoutShell(node) &&
          buildTranslatableText(node).text.length >= MIN_TEXT_LENGTH &&
          // 折叠 details 内仅 summary（折叠标题）可见可翻译，其余内容跳过
          (!node.closest('details:not([open])') || node.closest('summary'))) {
        return node;
      }
      node = node.parentElement;
    }
    // 正文根容器空白/内边距：吸附到容器内最近的候选块
    if (rootForSnap) {
      return findNearestPickerCandidate(rootForSnap, clientX, clientY);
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

  /** 应用一次悬停位置（PDF 走段落模型，HTML 走候选块） */
  function applyPickerMove(clientX, clientY) {
    if (!pickerActive) return;
    if (isPdfViewerPage()) {
      // 覆盖层自身会挡住 elementFromPoint，先临时隐藏再探测（与 findPickable 一致）
      var prevDisplay = overlay ? overlay.style.display : null;
      if (overlay) overlay.style.display = 'none';
      var hitEl = document.elementFromPoint(clientX, clientY);
      if (overlay && prevDisplay !== null) overlay.style.display = prevDisplay;
      var pdfPage = pdfPageElement(hitEl);
      var para = pdfPage ? pdfParagraphAt(pdfPage, clientX, clientY) : null;
      currentPdfPara = para ? { pageEl: pdfPage, para: para } : null;
      currentPick = null;
      if (currentPdfPara) {
        var pr = pdfPageBox(pdfPage);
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

    var pick = findPickable(clientX, clientY);
    currentPick = pick;
    if (pick) {
      positionOverlay(pick.getBoundingClientRect());
    } else if (overlay) {
      overlay.style.display = 'none';
    }
  }

  /**
   * 节流 ~16ms：窗口内的事件不丢弃，记住最后一次位置并在窗口结束时补发，
   * 这样快速移动鼠标后停住（不再产生新事件）高亮也能落到最终位置。
   */
  function onPickerMove(e) {
    if (!pickerActive) return;
    var now = Date.now();
    if (now - lastMoveTime >= 16) {
      lastMoveTime = now;
      pendingPickerMove = null;
      if (pickerMoveTimer !== null) {
        clearTimeout(pickerMoveTimer);
        pickerMoveTimer = null;
      }
      applyPickerMove(e.clientX, e.clientY);
      return;
    }
    pendingPickerMove = { clientX: e.clientX, clientY: e.clientY };
    if (pickerMoveTimer !== null) return;
    pickerMoveTimer = setTimeout(function () {
      pickerMoveTimer = null;
      if (!pickerActive) {
        pendingPickerMove = null;
        return;
      }
      var move = pendingPickerMove;
      pendingPickerMove = null;
      if (!move) return;
      lastMoveTime = Date.now();
      applyPickerMove(move.clientX, move.clientY);
    }, Math.max(0, 16 - (now - lastMoveTime)));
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

  /**
   * 页面内坐标基准：PDF.js 的 .page 在普通模式下有 9px 透明边框（--page-border），
   * 绝对定位浮层相对 padding box 定位，而 getBoundingClientRect() 含边框。
   * 统一扣除边框，否则段落百分比坐标会叠加上边框偏移（实测 9px，覆盖模式盖不住原文）。
   */
  function pdfPageBox(pageEl) {
    var rect = pageEl.getBoundingClientRect();
    var borderLeft = 0, borderTop = 0, borderRight = 0, borderBottom = 0;
    try {
      if (typeof getComputedStyle === 'function') {
        var cs = getComputedStyle(pageEl);
        borderLeft = parseFloat(cs.borderLeftWidth) || 0;
        borderTop = parseFloat(cs.borderTopWidth) || 0;
        borderRight = parseFloat(cs.borderRightWidth) || 0;
        borderBottom = parseFloat(cs.borderBottomWidth) || 0;
      }
    } catch (e) {}
    if (!borderLeft && typeof pageEl.clientLeft === 'number') borderLeft = pageEl.clientLeft || 0;
    if (!borderTop && typeof pageEl.clientTop === 'number') borderTop = pageEl.clientTop || 0;
    if (!borderRight) borderRight = borderLeft;
    if (!borderBottom) borderBottom = borderTop;
    return {
      left: rect.left + borderLeft,
      top: rect.top + borderTop,
      width: Math.max(0, rect.width - borderLeft - borderRight),
      height: Math.max(0, rect.height - borderTop - borderBottom)
    };
  }

  function collectPdfParagraphs(pageEl) {
    if (!pageEl) return [];
    var layer = pageEl.querySelector('.textLayer');
    if (!layer) return [];
    // 悬停时会反复调用：按实际渲染尺寸缓存，缩放/重渲染后自动失效
    var pageRect = pdfPageBox(pageEl);
    if (!pageRect.width || !pageRect.height) return [];
    var cacheKey = Math.round(pageRect.width) + 'x' + Math.round(pageRect.height);
    if (pageEl.__aiPdfParaCache && pageEl.__aiPdfParaCache.key === cacheKey) {
      return pageEl.__aiPdfParaCache.paras;
    }
    var spans = [].slice.call(layer.querySelectorAll('span')).filter(function (sp) {
      return sp.textContent && sp.textContent.trim().length > 0;
    });
    if (!spans.length) return [];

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
    var pageRect = pdfPageBox(pageEl);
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

  // ==================== PDF 浮层几何（纯函数，node 可测） ====================
  //
  // 浮层坐标必须以页面渲染尺寸为基准保存"相对度量"，缩放/重渲染/容器尺寸变化时
  // 重新换算成像素并整体重排，不能把某次缩放下的 px 写死。

  /** 单段与合并组必须用可区分的键（同一段坐标下两者会撞键） */
  function pdfTranslationKey(para, kind) {
    var prefix = kind === 'group' ? 'group:' : 'single:';
    return prefix + Number(para.topPct).toFixed(2) + ':' + Number(para.leftPct).toFixed(2);
  }

  /** 段落相对度量：只依赖百分比，缩放后仍可还原成当前像素几何 */
  function pdfParagraphRelative(para, pageWidth, pageHeight) {
    var h = pageHeight || 1;
    return {
      topPct: para.topPct,
      bottomPct: para.bottomPct,
      leftPct: para.leftPct,
      widthPct: para.widthPct,
      lineHPct: para.lineHPct !== undefined ? para.lineHPct : ((para.lineH || 0) / h) * 100,
      fontSizePct: para.fontSizePct !== undefined ? para.fontSizePct : ((para.fontSize || 0) / h) * 100,
      col: para.col,
      heading: !!para.heading
    };
  }

  /** 相对度量 → 当前页面尺寸下的像素段落（与 collectPdfParagraphs 同形） */
  function pdfRelativeToParagraph(rel, pageWidth, pageHeight) {
    var left = (rel.leftPct / 100) * pageWidth;
    var top = (rel.topPct / 100) * pageHeight;
    return {
      left: left,
      top: top,
      right: left + (rel.widthPct / 100) * pageWidth,
      bottom: (rel.bottomPct / 100) * pageHeight,
      widthPct: rel.widthPct,
      lineH: ((rel.lineHPct || 0) / 100) * pageHeight,
      fontSize: ((rel.fontSizePct || 0) / 100) * pageHeight,
      col: rel.col,
      heading: !!rel.heading
    };
  }

  /**
   * 纯几何排版：给定页面尺寸、段落相对度量、译文、已占用区间（px）与段落模型，
   * 决定贴下方（below）还是原位覆盖（cover）并返回当前页面尺寸下的像素布局。
   * 同一份输入在任意缩放下都按比例产出，保证锚定段落、不越界、不重叠。
   */
  function computePdfBoxLayout(pageWidth, pageHeight, rel, translation, bands, blocks) {
    var para = pdfRelativeToParagraph(rel, pageWidth, pageHeight);
    translation = translation || '';
    bands = bands || [];

    // 1) 估算浮层高度：按字符数与宽度推算（CJK 更宽），并在覆盖模式下受段落高度约束
    var boxLeftPct = Math.max(0, Math.min(rel.leftPct, 96));
    var boxWidthPct = Math.max(4, Math.min(92, Math.max(22, rel.widthPct + 6), 100 - boxLeftPct));
    var boxLeft = (boxLeftPct / 100) * pageWidth;
    var boxWidthPx = (boxWidthPct / 100) * pageWidth;
    var boxRight = boxLeft + boxWidthPx;
    var lineH = para.lineH || Math.max(10, para.bottom - para.top);
    var fontSize = para.heading
      ? Math.max(12, Math.min(26, Math.round((para.fontSize || lineH) * 0.95)))
      : Math.max(10, Math.min(14, Math.round(lineH * 0.9)));
    var approxCharsPerLine = Math.max(8, Math.floor(boxWidthPx / (fontSize * 1.05)));
    var approxLines = Math.max(1, Math.ceil(translation.length / approxCharsPerLine));
    var estimatedHeight = approxLines * fontSize * 1.5 + 10;

    // 2) 障碍物只算"水平方向真的会碰到"的浮层。双栏页里另一栏的浮层不是障碍 ——
    //    之前不分栏就一律避开，导致右栏整段被判成"没空间"而全部跳过。
    var obstacles = bands.filter(function (b) {
      return b.right > boxLeft + 1 && b.left < boxRight - 1;
    });

    // 3) 纵向区间：下界 = 下一段 / 下方浮层 / 页面底部三者最近者
    var nextTop = pageHeight - 2;
    var paras = blocks || [];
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
    if (top < 0) top = 0;
    if (bottom > pageHeight) bottom = pageHeight;
    var room = bottom - top;
    var freeBelow = bottom - (para.bottom + 3);

    // 贴下方：下方空白放得下就放（不遮原文），高度不得超过页面下边界
    var placeBelow = freeBelow >= Math.min(estimatedHeight, 64) && para.bottom >= top;
    if (placeBelow) {
      var topPx = Math.max(0, Math.min(para.bottom + 3, pageHeight - 14));
      var maxHeightPx = Math.max(14, Math.floor(Math.min(freeBelow, pageHeight - topPx)));
      return {
        mode: 'below',
        leftPct: boxLeftPct,
        widthPct: boxWidthPct,
        topPx: Math.round(topPx),
        maxHeightPx: maxHeightPx,
        fontSizePx: fontSize
      };
    }

    // 原位覆盖：至少盖住该段落；下方还有空白就继续向下长（少滚动、不压别的段）
    if (room < 14) return null;   // 挤不出空间又不该压住别的译文：宁可不插
    var paraHeight = Math.max(14, para.bottom - para.top);
    var coverHeight = Math.min(Math.max(paraHeight, estimatedHeight + 6), room);
    coverHeight = Math.max(14, Math.min(coverHeight, pageHeight - top));
    var fitFont = Math.max(9, Math.min(fontSize, Math.floor(coverHeight / Math.max(1, approxLines) / 1.5)));
    return {
      mode: 'cover',
      leftPct: boxLeftPct,
      widthPct: boxWidthPct,
      topPx: Math.round(top),
      heightPx: Math.round(coverHeight),
      fontSizePx: fitFont
    };
  }

  /** 布局占用的页面矩形（用于后续浮层避让；按 max-width / max-height 保守计算） */
  function pdfLayoutBand(layout, pageWidth) {
    var left = (layout.leftPct / 100) * pageWidth;
    var right = ((layout.leftPct + layout.widthPct) / 100) * pageWidth;
    var height = layout.mode === 'cover' ? layout.heightPx : layout.maxHeightPx;
    return { left: left, right: right, top: layout.topPx, bottom: layout.topPx + height };
  }

  function applyPdfBoxLayout(box, layout) {
    var fontSize = layout.fontSizePx;
    box.setAttribute('data-mode', layout.mode);
    box.style.setProperty('left', layout.leftPct + '%', 'important');
    box.style.setProperty('max-width', layout.widthPct + '%', 'important');
    box.style.setProperty('top', layout.topPx + 'px', 'important');
    box.style.setProperty('font-size', fontSize + 'px', 'important');
    box.style.setProperty('overflow', 'auto', 'important');
    if (layout.mode === 'cover') {
      box.style.removeProperty('max-height');
      box.style.setProperty('height', layout.heightPx + 'px', 'important');
    } else {
      box.style.removeProperty('height');
      box.style.setProperty('max-height', layout.maxHeightPx + 'px', 'important');
    }
    return box;
  }

  /**
   * 缩放/重渲染/页面尺寸变化后重排一页上的全部浮层。
   * 每个浮层只保存相对度量，这里按当前页面尺寸重新计算全部布局，
   * 因此不会残留旧缩放下的 px 位置，也不会互相重叠或越出页面。
   */
  function relayoutPdfPage(pageEl) {
    if (!pageEl) return;
    var rect = pdfPageBox(pageEl);
    if (!rect || !rect.width || !rect.height) return;
    var blocks = collectPdfParagraphs(pageEl);
    var entries = [];
    var records = pageEl.__aiPdfOverlayRecords;
    if (records && typeof records.forEach === 'function' && records.size) {
      // PDF.js 的 pageView.reset() 在缩放/重渲染时会清掉 .page 下除官方图层外的子节点
      // （包括已经插入的浮层）。浮层的相对度量和译文保存在 __aiPdfOverlayRecords 里，
      // 这里发现 DOM 节点缺失时重建，保证缩放后浮层仍在而不是永久消失。
      records.forEach(function (rec, key) {
        var box = pageEl.querySelector('.' + PDF_TRANSLATION_CLASS + '[data-key="' + key + '"]');
        if (!box) {
          box = createPdfBoxElement(pageEl, rec);
          if (pageEl.style && typeof window !== 'undefined' &&
              window.getComputedStyle(pageEl).position === 'static') {
            pageEl.style.setProperty('position', 'relative');
          }
          pageEl.appendChild(box);
        }
        rec.box = box;
        entries.push({ box: box, rel: rec.rel, text: rec.text || '' });
      });
    } else {
      var boxes = [].slice.call(pageEl.querySelectorAll('.' + PDF_TRANSLATION_CLASS));
      if (!boxes.length) return;
      entries = boxes.filter(function (box) {
        return !!box.__aiPdfRel;
      }).map(function (box) {
        return { box: box, rel: box.__aiPdfRel, text: box.__aiPdfText || '' };
      });
    }
    if (!entries.length) return;
    entries.sort(function (a, b) {
      return (a.rel.topPct - b.rel.topPct) || (a.rel.leftPct - b.rel.leftPct);
    });
    var bands = [];
    entries.forEach(function (entry) {
      var layout = computePdfBoxLayout(rect.width, rect.height, entry.rel, entry.text, bands, blocks);
      if (!layout) {
        entry.box.setAttribute('data-pdf-collapsed', 'true');
        return;
      }
      entry.box.removeAttribute('data-pdf-collapsed');
      applyPdfBoxLayout(entry.box, layout);
      bands.push(pdfLayoutBand(layout, rect.width));
    });
  }

  function relayoutAllPdfBoxes() {
    if (!isPdfViewerPage()) return;
    var pages = [].slice.call(document.querySelectorAll('#viewerContainer .page, .pdfViewer .page'));
    for (var i = 0; i < pages.length; i++) relayoutPdfPage(pages[i]);
  }

  // ==================== PDF 浮层随缩放/重渲染重排 ====================
  var pdfRelayoutTimer = null;
  var pdfRelayoutBound = false;
  var pdfRelayoutObserver = null;
  var pdfResizeObserver = null;
  var pdfObservedPages = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
  var pdfEventBusBound = false;

  function schedulePdfRelayout() {
    if (!isPdfViewerPage()) return;
    if (pdfRelayoutTimer !== null) clearTimeout(pdfRelayoutTimer);
    pdfRelayoutTimer = setTimeout(function () {
      pdfRelayoutTimer = null;
      relayoutAllPdfBoxes();
    }, 60);
  }

  function bindPdfEventBus() {
    var app = typeof window !== 'undefined' ? window.PDFViewerApplication : null;
    if (!app || !app.eventBus || pdfEventBusBound) return;
    pdfEventBusBound = true;
    ['scalechanging', 'pagerendered', 'textlayerrendered'].forEach(function (name) {
      try { app.eventBus.on(name, schedulePdfRelayout); } catch (e) {}
    });
  }

  function observePdfPages() {
    if (!isPdfViewerPage()) return;
    var pages = [].slice.call(document.querySelectorAll('#viewerContainer .page, .pdfViewer .page'));
    if (typeof ResizeObserver !== 'undefined' && !pdfResizeObserver) {
      pdfResizeObserver = new ResizeObserver(schedulePdfRelayout);
    }
    if (pdfResizeObserver && pdfObservedPages) {
      pages.forEach(function (pg) {
        if (pdfObservedPages.has(pg)) return;
        pdfObservedPages.add(pg);
        try { pdfResizeObserver.observe(pg); } catch (e) {}
      });
    }
    bindPdfEventBus();
  }

  function bindPdfRelayoutWatch() {
    if (!isPdfViewerPage() || pdfRelayoutBound) return;
    pdfRelayoutBound = true;
    window.addEventListener('resize', schedulePdfRelayout);
    if (typeof ResizeObserver !== 'undefined') {
      if (!pdfResizeObserver) pdfResizeObserver = new ResizeObserver(schedulePdfRelayout);
      var container = document.getElementById('viewerContainer');
      if (container) pdfResizeObserver.observe(container);
    }
    if (typeof MutationObserver !== 'undefined') {
      var target = document.getElementById('viewerContainer') || document.documentElement;
      if (target) {
        pdfRelayoutObserver = new MutationObserver(function (mutations) {
          // 忽略我们自己给浮层写的样式，避免重排 → 变更 → 再重排的循环
          var relevant = mutations.some(function (m) {
            if (m.type === 'attributes' && m.target && m.target.classList &&
                m.target.classList.contains(PDF_TRANSLATION_CLASS)) return false;
            return true;
          });
          if (!relevant) return;
          observePdfPages();
          schedulePdfRelayout();
        });
        pdfRelayoutObserver.observe(target, {
          childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class']
        });
      }
    }
    observePdfPages();
  }

  // ==================== PDF 浮层插入与键冲突处理 ====================

  /** 每页浮层的持久记录（页面重渲染清空 DOM 后据此重建） */
  function pdfOverlayRecords(pageEl) {
    if (!pageEl.__aiPdfOverlayRecords) pageEl.__aiPdfOverlayRecords = new Map();
    return pageEl.__aiPdfOverlayRecords;
  }

  /** 移除浮层 DOM 并同步删记录（取消按钮/碰撞放弃/整组替换都必须走这里） */
  function removePdfTranslationBox(pageEl, box) {
    var key = box && box.getAttribute ? box.getAttribute('data-key') : '';
    if (pageEl && key && pageEl.__aiPdfOverlayRecords) {
      pageEl.__aiPdfOverlayRecords.delete(key);
    }
    if (box && typeof box.remove === 'function') box.remove();
  }

  function createPdfBoxElement(pageEl, rec) {
    var box = document.createElement('div');
    box.className = PDF_TRANSLATION_CLASS;
    themeAttr(box);
    box.setAttribute('data-ai-is-translation', 'true');
    box.setAttribute('data-key', rec.key);
    box.__aiPara = rec.para;
    box.__aiPdfRel = rec.rel;
    box.__aiPdfText = rec.text;
    if (rec.memberKeys) box.__aiPdfMemberKeys = rec.memberKeys.slice();
    box.textContent = rec.text;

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
      removePdfTranslationBox(pageEl, box);
    });
    box.appendChild(cancel);
    return box;
  }

  /** 已存在浮层查找：单段同时要识别被合并组覆盖的情况 */
  function findExistingPdfBox(pageEl, para) {
    var isGroup = !!para.group;
    var key = pdfTranslationKey(para, isGroup ? 'group' : 'single');
    var existing = pageEl.querySelector('.' + PDF_TRANSLATION_CLASS + '[data-key="' + key + '"]');
    if (existing) return existing;
    if (!isGroup) {
      var boxes = pageEl.querySelectorAll('.' + PDF_TRANSLATION_CLASS);
      for (var i = 0; i < boxes.length; i++) {
        var keys = boxes[i].__aiPdfMemberKeys;
        if (keys && keys.indexOf(key) !== -1) return boxes[i];
      }
    }
    var records = pageEl.__aiPdfOverlayRecords;
    if (records && typeof records.get === 'function') {
      var rec = records.get(key);
      if (rec) return rec.box || rec;
      if (!isGroup) {
        var hit = null;
        records.forEach(function (r) {
          if (!hit && r.memberKeys && r.memberKeys.indexOf(key) !== -1) hit = r;
        });
        if (hit) return hit.box || hit;
      }
    }
    return null;
  }

  /** 整组翻译时移除组内成员的单段浮层，避免留下重复/重叠浮层 */
  function removeExistingSingleBoxesForGroup(pageEl, para) {
    if (!para.group) return;
    var keys = para.memberKeys || [pdfTranslationKey(para, 'single')];
    var records = pageEl.__aiPdfOverlayRecords;
    for (var i = 0; i < keys.length; i++) {
      var el = pageEl.querySelector('.' + PDF_TRANSLATION_CLASS + '[data-key="' + keys[i] + '"]');
      if (el) removePdfTranslationBox(pageEl, el);
      else if (records && typeof records.delete === 'function') records.delete(keys[i]);
    }
  }

  function insertPdfTranslationBox(pageEl, para, translation, blocks) {
    var isGroup = !!para.group;
    var key = pdfTranslationKey(para, isGroup ? 'group' : 'single');
    var existing = findExistingPdfBox(pageEl, para);
    if (existing) return existing;
    if (isGroup) removeExistingSingleBoxesForGroup(pageEl, para);

    var pageRect = pdfPageBox(pageEl);
    if (!pageRect.width || !pageRect.height) return null;
    var rel = pdfParagraphRelative(para, pageRect.width, pageRect.height);
    var bands = usedBands(pageEl, pageRect);
    var paras = (blocks && blocks.length) ? blocks : collectPdfParagraphs(pageEl);
    var layout = computePdfBoxLayout(pageRect.width, pageRect.height, rel, translation, bands, paras);
    if (!layout) return null;

    var records = pdfOverlayRecords(pageEl);
    var rec = {
      key: key, rel: rel, text: translation, para: para,
      memberKeys: para.memberKeys ? para.memberKeys.slice() : null, box: null
    };
    records.set(key, rec);
    var box = createPdfBoxElement(pageEl, rec);
    box.__aiPdfRel = rel;
    rec.box = box;
    applyPdfBoxLayout(box, layout);

    if (window.getComputedStyle(pageEl).position === 'static') {
      pageEl.style.setProperty('position', 'relative');
    }
    pageEl.appendChild(box);
    bindPdfRelayoutWatch();
    observePdfPages();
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
    var pageRect = pdfPageBox(pageEl);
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
      removePdfTranslationBox(pageEl, box);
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
    if (findExistingPdfBox(pageEl, para)) return null;

    var token = pageGeneration.epoch();
    // #78 预取命中：内存缓存直接出浮层（连骨架都不建、绝不重复请求），
    // 点击是用户真实读取：读取动作会把预取条目提升为正式缓存条目（落盘）
    var translation = blockCache.getCache(para.text, { mode: pageActualMode || undefined });
    if (translation === undefined) {
      // 进行中骨架只给 picker 单段入口；整页批量（translatePdfVisiblePages）保持原行为
      var skeleton = options && options.pending ? createPdfPendingSkeleton(pageEl, para) : null;
      try {
        translation = await blockCache.withCache(para.text, function () {
          // PDF 批量（并发 3）与 picker 单段同样计入全页预算
          return pickerPrefetchLimiter.run(function () {
            return translateWithSplitting(para.text).then(function (value) {
              if (!pageGeneration.isCurrent(token)) throw new Error('STALE_TRANSLATION');
              return { value: value.translation, mode: value.mode };
            });
          }, { user: true });
        }, { mode: pageActualMode || undefined });
      } finally {
        // 成功/失败/过期都摘掉骨架；真实浮层随后一次性定位，绝不边流边重排
        if (skeleton) skeleton.remove();
      }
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
    var pageRect = pdfPageBox(pageEl);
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
            c.memberKeys.push(pdfTranslationKey(p, 'single'));
            return;
          }
        }
      }
      var singleKey = pdfTranslationKey(p, 'single');
      out.push({
        index: out.length, text: p.text,
        left: p.left, top: p.top, right: p.right, bottom: p.bottom,
        leftPct: p.leftPct, topPct: p.topPct, bottomPct: p.bottomPct, widthPct: p.widthPct,
        lineH: p.lineH, fontSize: p.fontSize, heading: p.heading, col: p.col,
        group: isBullet(p.text.trim()), count: 1, memberKeys: [singleKey]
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
    var pages = document.querySelectorAll('#viewerContainer .page, .pdfViewer .page');
    for (var p = 0; p < pages.length; p++) {
      if (pages[p].__aiPdfOverlayRecords) pages[p].__aiPdfOverlayRecords.clear();
    }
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
      if (isInsideInteractiveControl(el)) continue;
      // 折叠 details 内仅 summary（折叠标题）可见可翻译，其余内容（faq-body 等）跳过；
      // 展开后（open 属性）整棵子树正常收集
      if (el.closest('details:not([open])') && !el.closest('summary')) continue;
      if (isCodeBlock(el)) continue;
      // 跳过非叶子（含有子可翻译块）
      if (el.querySelector(PICKABLE_SELECTOR)) continue;
      // 过滤掉控件附属文本后没有剩余正文：不收集、不计数、不发请求
      if (buildTranslatableText(el).text.length < MIN_TEXT_LENGTH) continue;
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
      await translateSingleBlock(blockEl, { allowInlineCode: true });
      return { translated: leafText.length >= MIN_TEXT_LENGTH ? 1 : 0 };
    }
    var blocks = collectLeafTextBlocks(blockEl);
    if (blocks.length === 0) {
      // 无叶子块，降级为整块翻译（PDF 文本层等场景可能整块无正文）
      var wholeText = buildTranslatableText(blockEl).text;
      await translateSingleBlock(blockEl, { allowInlineCode: true });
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
      // 点击接管这次预取：紧接着的退出模式不会把它掐掉（结果由同键请求复用，不重复发）
      adoptPickerPrefetchTexts([job.para.text]);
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
      // 点击接管预取（容器块接管它的全部叶子块）：退出模式时这支请求继续跑
      adoptPickerPrefetch(target);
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
    // 点空白退出：HTML 路径看 currentPick，PDF 段落只记在 currentPdfPara 上
    // （真实鼠标序列 mousemove → mousedown → click 里，PDF 的 currentPick 恒为 null）。
    // 只看 currentPick 会让 mousedown 先退出模式并移除 click 监听，PDF 段落永远点不翻译。
    if (!currentPick && !currentPdfPara) {
      exitPickerMode();
    }
  }

  // ==================== 还原全部 ====================

  function revertAll() {
    // 推进代际：所有在途翻译（单块 + 整页批次 + PDF 段落）立即作废，不再插入译文
    pageGeneration.invalidate();
    // 还原也是「退出/放弃」：在途预取一并中止（后台真正断开 fetch）
    stopPickerPrefetch();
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
      bindPdfRelayoutWatch();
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
      if (area !== 'sync') return;
      // 翻译模式/密钥/模型/端点变化：此前记录的实际生效模式可能已过期，交给下一次响应重新确定
      if (changes.translationMode || changes.apiKey || changes.model ||
          changes.customModel || changes.apiBaseUrl) {
        pageActualMode = '';
      }
      if (!changes.uiTheme) return;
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
