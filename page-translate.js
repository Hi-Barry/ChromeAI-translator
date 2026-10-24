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
  var INTERACTIVE_SELECTOR = 'button, a[href], [role="button"], [role="tab"], select, input, textarea';

  // 翻译缓存：缓存上下文模块（键 = text|targetLanguage|mode）
  // 语言/模式由模块内部订阅 storage 统一维护，读写同源，调用方不接触键维度
  var blockCache = CacheContext.create();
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

    try {
      // 查询顺序 LRU → IndexedDB → API → 回填，由缓存上下文模块单点实现
      var translation = await blockCache.withCache(text, function () {
        return translateWithSplitting(text);
      });
      // 还原 <code> 占位符为原始内容
      translation = CodeFragments.restore(translation, built.fragments);
      // insertTranslation 会把 data-ai-translated 从 'pending' 改成 'true'
      insertTranslation(blockEl, translation);
    } catch (err) {
      // 翻译失败：清除 pending 标记，允许下次重试
      blockEl.removeAttribute('data-ai-translated');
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
    overlay.style.display = 'none';
    document.documentElement.appendChild(overlay);

    // 禁用文本选择
    savedUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';

    document.addEventListener('mousemove', onPickerMove, true);
    document.addEventListener('click', onPickerClick, true);
    document.addEventListener('keydown', onPickerKeyDown, true);
    document.addEventListener('mousedown', onPickerMouseDown, true);

    showToast('点击要翻译的区块，按 Esc 退出', 'info');
    console.log(LOG_PREFIX, 'Picker mode entered');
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
    console.log(LOG_PREFIX, 'Picker mode exited');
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
    // 排除交互元素内部
    if (el.closest(INTERACTIVE_SELECTOR)) return null;

    // 向上找最近的候选块
    var node = el;
    while (node && node !== document.body) {
      if (PICKABLE_TAGS.indexOf(node.tagName) !== -1 &&
          isVisible(node) &&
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

    var pick = findPickable(e.clientX, e.clientY);
    currentPick = pick;
    if (pick) {
      positionOverlay(pick.getBoundingClientRect());
    } else if (overlay) {
      overlay.style.display = 'none';
    }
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
   * 翻译选取的区块：
   * - 叶子块直接翻译
   * - 容器块遍历内部所有叶子文本块，并发翻译
   */
  async function translatePickedBlock(blockEl) {
    if (isLeafTextBlock(blockEl)) {
      await translateSingleBlock(blockEl);
      return;
    }
    var blocks = collectLeafTextBlocks(blockEl);
    if (blocks.length === 0) {
      // 无叶子块，降级为整块翻译
      await translateSingleBlock(blockEl);
      return;
    }
    showToast('正在翻译 ' + blocks.length + ' 个文本块...', 'info');
    var CONCURRENCY = 5;
    for (var i = 0; i < blocks.length; i += CONCURRENCY) {
      var batch = blocks.slice(i, i + CONCURRENCY);
      await Promise.allSettled(batch.map(function (b) {
        return translateSingleBlock(b).catch(function (err) {
          console.warn(LOG_PREFIX, 'Block translation failed:', err);
        });
      }));
    }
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
      showToast('没有可翻译的文本', 'info');
      return;
    }
    pageAllTranslating = true;
    showToast('正在翻译整页（' + blocks.length + ' 个文本块）...', 'info');
    var failed = 0;
    var CONCURRENCY = 5;
    for (var i = 0; i < blocks.length; i += CONCURRENCY) {
      var batch = blocks.slice(i, i + CONCURRENCY);
      await Promise.allSettled(batch.map(function (b) {
        return translateSingleBlock(b).catch(function (err) {
          failed++;
          console.warn(LOG_PREFIX, 'Block translation failed:', err);
        });
      }));
    }
    pageAllTranslating = false;
    if (failed > 0) {
      showToast(failed + ' 个文本块翻译失败，可再次触发翻译重试', 'warn');
    }
  }

  function onPickerClick(e) {
    if (!pickerActive) return;
    // 忽略 FAB 自身产生的 click（FAB 点击→mouseup→enterPickerMode→浏览器补发 click）
    if (e.target.closest('.ai-translate-fab, .ai-fab-menu, #ai-translate-toast')) return;
    e.preventDefault();
    e.stopPropagation();
    // 立即停止冒泡，避免触发页面原有点击

    var target = currentPick;
    if (target) {
      translatePickedBlock(target).catch(function (err) {
        console.warn(LOG_PREFIX, 'Block translation failed:', err);
        showToast(err.message || '翻译失败');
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
    console.log(LOG_PREFIX, 'Reverted all translations');
  }

  // ==================== Toast ====================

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
      wordBreak: 'break-word',
      animation: 'ai-translate-menu-in 0.2s ease-out'
    });
    document.documentElement.appendChild(toast);

    toastTimer = setTimeout(function () {
      if (toast.parentNode) toast.remove();
      toastTimer = null;
    }, 5000);
  }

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

    // 整页翻译（PDF viewer 中 canvas 渲染无 DOM 文本，不显示）
    var isPdfViewer = location.protocol === 'chrome-extension:' &&
                      location.pathname.toLowerCase().indexOf('pdf-viewer.html') !== -1;
    if (!isPdfViewer) {
      var allItem = document.createElement('div');
      allItem.className = 'ai-fab-menu-item';
      allItem.innerHTML = '<span class="ai-fab-menu-icon">📄</span><span>翻译整页</span>';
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
    textItem.innerHTML = '<span class="ai-fab-menu-icon">🌐</span><span>文本选区翻译</span>';
    textItem.addEventListener('click', function (e) {
      e.stopPropagation();
      cancelFabMenuHide();
      hideFabMenu();
      enterPickerMode();
    });

    var imageItem = document.createElement('div');
    imageItem.className = 'ai-fab-menu-item';
    imageItem.innerHTML = '<span class="ai-fab-menu-icon">🖼️</span><span>图片选区翻译</span>';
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
    fab.textContent = '译';
    fab.setAttribute('title', '选区翻译（悬停展开菜单，拖动移动位置）');

    // 拖动 vs 点击判定
    var mouseDownX = 0, mouseDownY = 0, mouseDownTime = 0, isDragging = false, moved = false;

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
      mouseDownTime = Date.now();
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

    console.log(LOG_PREFIX, 'FAB created, appended to documentElement, display:', fab.style.display,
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
      // PDF viewer canvas 无 DOM 文本，整页翻译不可用（右键入口在 PDF 中点击时同样拒绝）
      var isPdfViewer = location.protocol === 'chrome-extension:' &&
                        location.pathname.toLowerCase().indexOf('pdf-viewer.html') !== -1;
      return MessageUtils.handleTabMessage(request, sender, sendResponse, function (sendResponse) {
        if (isPdfViewer) {
          sendResponse({ success: false, error: 'PDF 查看器不支持整页翻译' });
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
      console.log(LOG_PREFIX, 'PDF viewer detected, body overflow set to hidden');
    }

    window.loadConfig().then(function (config) {
      if (config.showPageTranslateFab || isPdfViewer) {
        // PDF viewer 中延迟创建 FAB，等 PDF.js 完全渲染
        // （PDF.js 可能动态修改 DOM，延迟可避免 FAB 被覆盖）
        if (isPdfViewer) {
          setTimeout(function () {
            createFAB(config);
            console.log(LOG_PREFIX, 'FAB created (delayed for PDF viewer)');
          }, 1000);
        } else {
          createFAB(config);
          console.log(LOG_PREFIX, 'Initialized with FAB');
        }
      } else {
        console.log(LOG_PREFIX, 'FAB disabled by config');
      }
    }).catch(function (err) {
      console.error(LOG_PREFIX, 'Init failed:', err);
    });
  }

  // 缓存键维度的目标语言/模式同步由 CacheContext 模块内部订阅（storage.onChanged）完成

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  console.log(LOG_PREFIX, 'Script loaded');
})();