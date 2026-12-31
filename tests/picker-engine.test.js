/**
 * 区块选区引擎行为契约测试（issue #99 / spec #99）
 *
 * 只通过轻量级内存 DOM 桩驱动公开 API：
 *   collectBlocks / getBlocks / pickAtPoint / expandSelection / extractText /
 *   refreshRects / isSelectionValid / invalidate
 * 断言只面向外部结果（选出的元素、提取文本、命中结果、容器链），
 * 不扫描业务源码、不依赖私有实现。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PickerEngine } = require('../picker-engine.js');

// ==================== 极简内存 DOM 桩 ====================
// 只提供引擎允许访问的字段：nodeType/tagName/nodeValue/parentElement/
// childNodes/getAttribute/isConnected；故意不提供 id/className/classList/
// querySelector/matches/closest/textContent。

function rect(left, top, width, height) {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height
  };
}

const OFFSCREEN_RECT = rect(-10000, -10000, 100, 20);

function textNode(value) {
  return {
    nodeType: 3,
    tagName: null,
    nodeValue: String(value),
    parentElement: null,
    childNodes: [],
    isConnected: true
  };
}

function appendChildren(parent, children) {
  if (children === undefined || children === null) return;
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === undefined || child === null) continue;
    if (Array.isArray(child)) {
      appendChildren(parent, child);
      continue;
    }
    const node = typeof child === 'string' || typeof child === 'number'
      ? textNode(child)
      : child;
    node.parentElement = parent;
    parent.childNodes.push(node);
  }
}

function el(tag, attrs, children, nodeRect, style) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs: attrs || {},
    nodeValue: null,
    parentElement: null,
    childNodes: [],
    isConnected: true,
    rect: nodeRect || OFFSCREEN_RECT,
    style: style || {},
    getAttribute(name) {
      if (Object.prototype.hasOwnProperty.call(this.attrs, name)) {
        return this.attrs[name];
      }
      return null;
    }
  };
  appendChildren(node, children);
  return node;
}

function appendChild(parent, child) {
  child.parentElement = parent;
  parent.childNodes.push(child);
  return child;
}

const DEFAULT_STYLE = {
  display: 'block',
  visibility: 'visible',
  opacity: '1',
  fontSize: '16px',
  color: 'rgb(0, 0, 0)',
  clip: 'auto',
  clipPath: 'none',
  position: 'static'
};

function inheritedStyle(node, name, fallback) {
  let current = node;
  while (current && current.nodeType === 1) {
    if (current.style && current.style[name] !== undefined) {
      return current.style[name];
    }
    current = current.parentElement;
  }
  return fallback;
}

function computedStyleOf(node) {
  const own = node.style || {};
  return {
    display: own.display !== undefined ? own.display : DEFAULT_STYLE.display,
    visibility: inheritedStyle(node, 'visibility', DEFAULT_STYLE.visibility),
    opacity: own.opacity !== undefined ? String(own.opacity) : DEFAULT_STYLE.opacity,
    fontSize: inheritedStyle(node, 'fontSize', DEFAULT_STYLE.fontSize),
    color: inheritedStyle(node, 'color', DEFAULT_STYLE.color),
    clip: own.clip !== undefined ? own.clip : DEFAULT_STYLE.clip,
    clipPath: own.clipPath !== undefined ? own.clipPath : DEFAULT_STYLE.clipPath,
    position: own.position !== undefined ? own.position : DEFAULT_STYLE.position
  };
}

function pointInRect(x, y, r) {
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

function geometricHitTest(root, x, y) {
  let best = null;
  function visit(node) {
    const style = computedStyleOf(node);
    if (style.display === 'none') return;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return;
    if (style.opacity === '0') return;
    if (!node.rect || !pointInRect(x, y, node.rect)) return;
    best = node;
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      if (children[i].nodeType === 1) visit(children[i]);
    }
  }
  if (root && root.nodeType === 1) visit(root);
  return best;
}

/**
 * 用给定 body 子节点创建一整套测试环境。
 * state 暴露 scroll / hitOverride / styleCalls / rectCalls 供用例控制。
 */
function makeEngine(children, opts = {}) {
  const body = el('body', {}, children, opts.bodyRect || rect(0, 0, 1280, 2000));
  const state = {
    scroll: { x: 0, y: 0 },
    viewport: { width: 1280, height: 800 },
    hitOverride: undefined,
    styleCalls: 0,
    rectCalls: 0
  };
  if (opts.scroll) state.scroll = { x: opts.scroll.x || 0, y: opts.scroll.y || 0 };
  const doc = { body, documentElement: body };
  const engine = PickerEngine.createPickerEngine({
    doc,
    styleOf(node) {
      state.styleCalls++;
      return computedStyleOf(node);
    },
    rectOf(node) {
      state.rectCalls++;
      const r = node.rect || OFFSCREEN_RECT;
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    },
    hitTest: opts.hitTest || function (x, y) {
      if (state.hitOverride !== undefined) {
        return state.hitOverride;
      }
      return geometricHitTest(body, x, y);
    },
    viewport: () => ({ ...state.viewport }),
    scroll: () => ({ ...state.scroll })
  });
  return { engine, state, body, doc };
}

function pickOverride(env, target, x, y, options) {
  env.state.hitOverride = target;
  try {
    return env.engine.pickAtPoint(x, y, options);
  } finally {
    env.state.hitOverride = undefined;
  }
}

function blockOf(engine, element) {
  return engine.getBlocks().find((b) => b.element === element) || null;
}

function elementsOf(blocks) {
  return blocks.map((b) => b.element);
}

// ==================== 1. GitHub README 复合结构 ====================

function buildGithubFixture() {
  const link = el('a', { id: 'gh-link', href: '#docs' }, ['docs'], rect(100, 140, 40, 24));
  const linkOne = el('a', { id: 'gh-link-one', href: '#a' }, ['One'], rect(40, 180, 30, 24));
  const linkTwo = el('a', { id: 'gh-link-two', href: '#b' }, ['Two'], rect(80, 180, 30, 24));
  const mixedCode = el('code', { id: 'gh-mixed-code' }, ['npm install'], rect(520, 232, 80, 16));
  const preCode = el('code', { id: 'gh-pre-code' }, ['line one\nline two'], rect(50, 350, 500, 80));
  const tooltipP = el('p', { id: 'gh-class-tooltip-p' }, ['Tooltip text'], rect(40, 460, 240, 24));
  const tabs = el('div', { id: 'gh-tabs', role: 'tablist' }, [
    el('a', { id: 'gh-tab-readme', role: 'tab', href: '#' }, ['README'], rect(10, 8, 80, 24)),
    el('a', { id: 'gh-tab-license', role: 'tab', href: '#' }, ['License'], rect(100, 8, 80, 24))
  ], rect(0, 0, 400, 40));
  const controlShell = el('div', { id: 'gh-control-shell' }, [
    el('button', { id: 'gh-copy', 'aria-labelledby': '_r_l_' }, ['Copy'], rect(40, 290, 60, 24)),
    el('span', { id: '_r_l_', 'data-component': 'Tooltip', 'aria-hidden': 'true' }, ['Copied'], rect(110, 290, 80, 24))
  ], rect(40, 290, 300, 40));
  const classTooltip = el('div', { id: 'gh-class-tooltip', class: 'gh-class-tooltip' }, [
    tooltipP
  ], rect(40, 460, 240, 40));
  const table = el('table', { id: 'gh-table' }, [
    el('tr', { id: 'gh-row' }, [
      el('td', { id: 'gh-cell-plain' }, ['Plain cell text'], rect(40, 230, 220, 40)),
      el('td', { id: 'gh-cell-code' }, [
        el('code', { id: 'gh-code' }, ['npx transitions-agent'], rect(270, 230, 220, 40))
      ], rect(270, 230, 220, 40)),
      el('td', { id: 'gh-cell-mixed' }, [
        'Run ', mixedCode, ' to start.'
      ], rect(500, 230, 220, 40))
    ], rect(40, 230, 700, 40))
  ], rect(40, 230, 700, 40));
  const article = el('article', { id: 'gh-readme-body', class: 'markdown-body' }, [
    el('h1', { id: 'gh-title' }, ['Project Title'], rect(40, 80, 600, 40)),
    el('p', { id: 'gh-desc' }, ['Read the ', link, ' now.'], rect(40, 140, 600, 24)),
    el('p', { id: 'gh-links' }, [linkOne, ' · ', linkTwo], rect(40, 180, 600, 24)),
    table,
    controlShell,
    el('pre', { id: 'gh-pre' }, [preCode], rect(40, 340, 600, 100)),
    classTooltip
  ], rect(20, 60, 760, 900));
  const wrap = el('div', {
    id: 'gh-clipboard-wrap',
    class: 'js-snippet-clipboard-copy-unpositioned'
  }, [article], rect(0, 40, 800, 960));
  const card = el('div', { id: 'gh-readme-card' }, [tabs, wrap], rect(0, 0, 1200, 1000));
  const main = el('main', { id: 'gh-main' }, [card], rect(0, 0, 1200, 1000));
  const aside = el('aside', { id: 'gh-sidebar' }, [
    el('h2', { id: 'gh-sidebar-title' }, ['Sidebar title'], rect(820, 80, 240, 30)),
    el('p', { id: 'gh-sidebar-desc' }, ['Sidebar description'], rect(820, 120, 240, 24))
  ], rect(800, 60, 300, 500));

  const env = makeEngine([main, aside], { bodyRect: rect(0, 0, 1200, 1000) });
  return Object.assign(env, {
    title: article.childNodes[0],
    desc: article.childNodes[1],
    links: article.childNodes[2],
    link,
    linkOne,
    linkTwo,
    cellPlain: table.childNodes[0].childNodes[0],
    cellCode: table.childNodes[0].childNodes[1],
    cellMixed: table.childNodes[0].childNodes[2],
    tabs,
    controlShell,
    pre: article.childNodes[5],
    classTooltip,
    classTooltipP: tooltipP,
    wrap,
    card,
    main,
    aside
  });
}

test('GitHub README 复合结构：收集、文本提取、容器链与命中', () => {
  const fx = buildGithubFixture();
  const { engine } = fx;
  const title = fx.title;
  const desc = fx.desc;
  const links = fx.links;
  const cellPlain = fx.cellPlain;
  const cellMixed = fx.cellMixed;
  const cellCode = fx.cellCode;
  const sidebarTitle = fx.aside.childNodes[0];
  const sidebarDesc = fx.aside.childNodes[1];

  const blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(
    elementsOf(blocks),
    [title, desc, links, cellPlain, cellMixed, sidebarTitle, sidebarDesc],
    '只收集可翻译的原子正文块（排除纯代码单元格、tooltip、页签、pre、按钮）'
  );

  const titleBlock = blockOf(engine, title);
  const descBlock = blockOf(engine, desc);
  const linksBlock = blockOf(engine, links);
  const mixedBlock = blockOf(engine, cellMixed);
  assert.strictEqual(titleBlock.kind, 'explicit');
  assert.strictEqual(titleBlock.text, 'Project Title');
  assert.strictEqual(titleBlock.order, 0);
  assert.strictEqual(titleBlock.translatable, true);
  assert.strictEqual(descBlock.text, 'Read the docs now.');
  assert.strictEqual(linksBlock.text, 'One · Two');
  assert.strictEqual(mixedBlock.text, 'Run [[c0]] to start.');
  assert.deepStrictEqual(mixedBlock.codeFragments, ['npm install']);

  // clipboard 包装祖先不阻断正文；article 与 wrap 块集相同 → 去重保留外层 wrap；
  // 卡片后代含 role=tablist → 外壳排除
  assert.deepStrictEqual(titleBlock.containers, [fx.wrap]);
  assert.deepStrictEqual(descBlock.containers, [fx.wrap]);
  assert.ok(!titleBlock.containers.includes(fx.main));
  assert.ok(!titleBlock.containers.includes(fx.body));

  // 纯代码单元格 extractText 契约
  const codeExtract = engine.extractText(cellCode);
  assert.strictEqual(codeExtract.text, '[[c0]]');
  assert.deepStrictEqual(codeExtract.codeFragments, ['npx transitions-agent']);
  assert.strictEqual(codeExtract.naturalLetters, 0);
  assert.strictEqual(codeExtract.translatable, false);

  // 混排容器剥离控件附属文案
  const shellExtract = engine.extractText(fx.controlShell);
  assert.strictEqual(shellExtract.text, '');
  assert.strictEqual(shellExtract.translatable, false);

  // 命中：标题 / 段落内链接 / 纯链接段落 / 表格单元格
  let sel = engine.pickAtPoint(300, 100);
  assert.strictEqual(sel.kind, 'block');
  assert.strictEqual(sel.element, title);
  assert.strictEqual(sel.anchorBlock, title);
  assert.strictEqual(sel.level, 0);
  assert.deepStrictEqual(sel.blocks, [title]);
  assert.deepStrictEqual(sel.rect, rect(40, 80, 600, 40));
  assert.strictEqual(sel.canExpand, true);
  assert.strictEqual(sel.canShrink, false);

  assert.strictEqual(engine.pickAtPoint(110, 150).element, desc, '正文内链接命中所属段落');
  assert.strictEqual(engine.pickAtPoint(50, 190).element, links, '纯链接段落命中段落本身');
  assert.strictEqual(engine.pickAtPoint(100, 250).element, cellPlain);
  assert.strictEqual(engine.pickAtPoint(660, 250).element, cellMixed);
  assert.strictEqual(engine.pickAtPoint(550, 240).element, cellMixed, '行内代码命中所属单元格');

  // 禁区：纯代码单元格 / pre / 按钮 / tooltip span / tooltip 类名内 p / 页签栏
  assert.strictEqual(engine.pickAtPoint(300, 250), null, '纯代码单元格悬停不出框');
  assert.strictEqual(engine.pickAtPoint(100, 380), null, 'pre 代码块悬停不出框');
  assert.strictEqual(engine.pickAtPoint(60, 300), null, '复制按钮悬停不出框');
  assert.strictEqual(engine.pickAtPoint(140, 300), null, 'aria-labelledby 引用的 tooltip 悬停不出框');
  assert.strictEqual(engine.pickAtPoint(100, 470), null, 'tooltip 类名容器内部悬停不出框');
  assert.strictEqual(engine.pickAtPoint(30, 20), null, '页签栏链接悬停不出框');

  // 空白归属最近容器区域：README 包装内边距 → wrap（整篇正文），侧栏空白 → aside（侧栏两块）
  const wrapBlank = engine.pickAtPoint(10, 50);
  assert.strictEqual(wrapBlank.kind, 'container');
  assert.strictEqual(wrapBlank.element, fx.wrap);
  assert.deepStrictEqual(wrapBlank.blocks, [title, desc, links, cellPlain, cellMixed]);
  const sidebarBlank = engine.pickAtPoint(900, 400);
  assert.strictEqual(sidebarBlank.kind, 'container');
  assert.strictEqual(sidebarBlank.element, fx.aside);
  assert.deepStrictEqual(sidebarBlank.blocks, [sidebarTitle, sidebarDesc]);

  // 容器升级：title → wrap（5 个正文块）
  const expanded = engine.expandSelection(sel, +1);
  assert.strictEqual(expanded.kind, 'container');
  assert.strictEqual(expanded.element, fx.wrap);
  assert.strictEqual(expanded.anchorBlock, title);
  assert.strictEqual(expanded.level, 1);
  assert.deepStrictEqual(expanded.blocks, [title, desc, links, cellPlain, cellMixed]);
  assert.strictEqual(expanded.canExpand, false);
  assert.strictEqual(expanded.canShrink, true);
});

// ==================== 2. 非 GitHub 通用网页 + header/footer 收窄 ====================

test('通用网页结构：正文链接放行、导航控件排除、普通 header 不剪枝', () => {
  const navLink = el('a', { id: 'nav-link', href: '#home' }, ['Home'], rect(10, 8, 60, 24));
  const nav = el('nav', { id: 'nav' }, [navLink], rect(0, 0, 1200, 40));
  const gpTitle = el('h1', { id: 'gp-title' }, ['Blog Title'], rect(20, 44, 400, 28));
  const gpSub = el('p', { id: 'gp-sub' }, ['Subtitle text'], rect(20, 76, 400, 20));
  const gpSignin = el('a', { id: 'gp-signin', href: '#signin' }, ['Sign in'], rect(20, 100, 100, 16));
  const gpHead = el('header', { id: 'gp-head' }, [gpTitle, gpSub, gpSignin], rect(0, 40, 1200, 80));

  const inlineLink = el('a', { id: 'gp-inline', href: '#link' }, ['链接'], rect(90, 140, 40, 24));
  const ref1 = el('a', { id: 'gp-ref1', href: '#x' }, ['Ref One'], rect(40, 180, 60, 24));
  const ref2 = el('a', { id: 'gp-ref2', href: '#y' }, ['Ref Two'], rect(120, 180, 60, 24));
  const listLink1 = el('a', { id: 'gp-list-link', href: '#l1' }, ['List One'], rect(40, 220, 60, 24));
  const listLink2 = el('a', { id: 'gp-list-link2', href: '#l2' }, ['List Two'], rect(40, 250, 60, 24));
  const li1 = el('li', { id: 'gp-li1' }, [listLink1], rect(40, 220, 600, 24));
  const li2 = el('li', { id: 'gp-li2' }, [listLink2], rect(40, 250, 600, 24));
  const gpPara = el('p', { id: 'gp-para' }, ['正文 ', inlineLink, ' 尾巴'], rect(40, 140, 600, 24));
  const gpLinks = el('p', { id: 'gp-links' }, [ref1, ' · ', ref2], rect(40, 180, 600, 24));
  const gpRefs = el('ul', { id: 'gp-refs' }, [li1, li2], rect(40, 220, 600, 60));
  const gpPost = el('div', { id: 'gp-post' }, [gpPara, gpLinks, gpRefs], rect(20, 130, 800, 570));
  const gpMain = el('main', { id: 'gp-main' }, [gpPost], rect(0, 120, 1200, 600));

  const siteNavLink = el('a', { id: 'gp-home', href: '#home' }, ['Home'], rect(10, 728, 60, 24));
  const siteNav = el('nav', { id: 'gp-hdr-nav' }, [siteNavLink], rect(0, 700, 400, 40));
  const siteTitle = el('h1', { id: 'gp-site-title' }, ['Site'], rect(500, 720, 200, 28));
  const siteHeader = el('header', { id: 'gp-site-nav-header' }, [siteNav, siteTitle], rect(0, 700, 1200, 80));

  const bannerTitle = el('h1', { id: 'gp-banner-title' }, ['Site Banner'], rect(20, 784, 300, 28));
  const bannerHeader = el('header', { id: 'gp-banner-header', role: 'banner' }, [bannerTitle], rect(0, 780, 1200, 40));

  const privacy = el('a', { id: 'gp-privacy', href: '#privacy' }, ['Privacy'], rect(10, 830, 80, 20));
  const copyText = el('p', { id: 'gp-copy' }, ['Copyright'], rect(10, 856, 300, 20));
  const gpFoot = el('footer', { id: 'gp-foot' }, [privacy, copyText], rect(0, 820, 1200, 60));

  const artLink = el('a', { id: 'gp-art-link', href: '#art' }, ['Article title'], rect(20, 884, 200, 28));
  const artTitle = el('h1', { id: 'gp-art-title' }, [artLink], rect(20, 884, 400, 28));
  const artHead = el('header', { id: 'gp-art-head' }, [artTitle], rect(0, 880, 1200, 60));
  const article = el('article', { id: 'gp-article' }, [artHead], rect(0, 880, 1200, 100));

  const fx = makeEngine([nav, gpHead, gpMain, siteHeader, bannerHeader, gpFoot, article], {
    bodyRect: rect(0, 0, 1200, 1000)
  });
  const { engine } = fx;

  const blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(
    elementsOf(blocks),
    [gpTitle, gpSub, gpPara, gpLinks, li1, li2, copyText, artTitle],
    '普通 header 的 h1/p 收集，nav/站点 header/banner header/页眉页脚链接不收集'
  );

  assert.strictEqual(blockOf(engine, gpPara).text, '正文 链接 尾巴');
  assert.strictEqual(blockOf(engine, gpLinks).text, 'Ref One · Ref Two');
  assert.strictEqual(blockOf(engine, li1).text, 'List One');
  assert.strictEqual(blockOf(engine, artTitle).text, 'Article title');

  // 正文链接 -> 所属段落 / 列表项；无 site 类名也正常命中
  assert.strictEqual(engine.pickAtPoint(100, 150).element, gpPara);
  assert.strictEqual(engine.pickAtPoint(50, 190).element, gpLinks);
  assert.strictEqual(engine.pickAtPoint(150, 190).element, gpLinks);
  assert.strictEqual(engine.pickAtPoint(50, 230).element, li1);

  // 普通 header 内标题可命中；页眉链接/导航/站点 header/banner header 均隐藏
  assert.strictEqual(engine.pickAtPoint(100, 55).element, gpTitle);
  assert.strictEqual(engine.pickAtPoint(100, 85).element, gpSub);
  assert.strictEqual(engine.pickAtPoint(30, 20), null, 'nav 内链接不命中');
  assert.strictEqual(engine.pickAtPoint(40, 108), null, '普通 header 内的 <a href> 按站点导航链接排除');
  assert.strictEqual(engine.pickAtPoint(100, 735), null, '含 nav 的站点 header 整棵排除');
  assert.strictEqual(engine.pickAtPoint(100, 795), null, 'role=banner 的 header 整棵排除');
  assert.strictEqual(engine.pickAtPoint(30, 840), null, 'footer 内链接排除');
  assert.strictEqual(engine.pickAtPoint(100, 865).element, copyText, '普通 footer 的正文段落可命中');
  assert.strictEqual(engine.pickAtPoint(100, 895).element, artTitle, 'article 内 header 的链接按正文处理');

  // 提取文本时剥离页眉链接
  const headExtract = engine.extractText(gpHead);
  assert.ok(headExtract.text.includes('Blog Title'));
  assert.ok(headExtract.text.includes('Subtitle text'));
  assert.ok(!headExtract.text.includes('Sign in'));
  assert.strictEqual(engine.extractText(nav).text, '');
  assert.strictEqual(engine.extractText(siteHeader).text, '');
});

// ==================== 3. 行内 span 优先级 ====================

test('行内 <span> 被最近的文本块吸收，不在 <p>/<div>/<li> 内独立成块', () => {
  // a) <p>Hello <span>x</span></p>
  const pSpan = el('span', {}, ['x'], rect(10, 10, 40, 20));
  const p = el('p', { id: 'p-hello' }, ['Hello ', pSpan], rect(0, 0, 600, 40));
  let env = makeEngine([p]);
  let blocks = env.engine.collectBlocks(env.body);
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].element, p);
  assert.strictEqual(blocks[0].kind, 'explicit');
  assert.strictEqual(blocks[0].text, 'Hello x');
  assert.strictEqual(env.engine.pickAtPoint(20, 20).element, p, '悬停 span 命中所属 P');

  // b) <div>直接文本<span>x</span></div>
  const dSpan = el('span', {}, ['x'], rect(100, 10, 40, 20));
  const div = el('div', { id: 'd-text' }, ['直接文本', dSpan], rect(0, 0, 600, 40));
  env = makeEngine([div]);
  blocks = env.engine.collectBlocks(env.body);
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].element, div);
  assert.strictEqual(blocks[0].kind, 'implicit');
  assert.strictEqual(blocks[0].text, '直接文本x');
  assert.strictEqual(env.engine.pickAtPoint(110, 20).element, div);

  // c) <li><span>ok</span></li>（单字母会被自然语言校验拦下，这里用 2 字母）
  const liSpan = el('span', {}, ['ok'], rect(5, 5, 30, 14));
  const li = el('li', { id: 'li-span' }, [liSpan], rect(0, 0, 400, 24));
  const ul = el('ul', {}, [li], rect(0, 0, 400, 24));
  env = makeEngine([ul]);
  blocks = env.engine.collectBlocks(env.body);
  assert.strictEqual(blocks.length, 1);
  assert.strictEqual(blocks[0].element, li);
  assert.strictEqual(blocks[0].kind, 'explicit');
  assert.strictEqual(blocks[0].text, 'ok');

  // d) <li><span>aa</span><p>bb</p></li> → 只有内部 P 是原子块
  const innerP = el('p', { id: 'li-inner-p' }, ['bb'], rect(5, 30, 300, 20));
  const complexLi = el('li', { id: 'li-complex' }, [
    el('span', {}, ['aa'], rect(5, 5, 20, 10)),
    innerP
  ], rect(0, 0, 400, 80));
  env = makeEngine([el('ul', {}, [complexLi], rect(0, 0, 400, 80))]);
  blocks = env.engine.collectBlocks(env.body);
  assert.deepStrictEqual(elementsOf(blocks), [innerP]);
  assert.strictEqual(blockOf(env.engine, innerP).text, 'bb');
  assert.deepStrictEqual(blockOf(env.engine, innerP).containers, [], '只有 1 个块的 LI 不可升级');

  // e) body > span 孤立文本 → SPAN 按隐式叶子准入
  const orphanSpan = el('span', { id: 'orphan-span' }, ['孤立'], rect(0, 0, 200, 20));
  env = makeEngine([orphanSpan]);
  blocks = env.engine.collectBlocks(env.body);
  assert.deepStrictEqual(elementsOf(blocks), [orphanSpan]);
  assert.strictEqual(blocks[0].kind, 'implicit');
  assert.strictEqual(blocks[0].text, '孤立');
  assert.strictEqual(env.engine.pickAtPoint(50, 10).element, orphanSpan);

  // f) 布局容器内与块级兄弟并列的 SPAN：布局容器本身不是文本块，
  //    SPAN 无块级后代且有直接可见文本 → 按隐式叶子收集（不能被布局容器吞掉）
  const cardTitle = el('span', { id: 'card-title' }, ['Card title'], rect(0, 0, 200, 20));
  const cardBody = el('div', { id: 'card-body' }, ['Card body text'], rect(0, 30, 300, 20));
  const cardDiv = el('div', { id: 'card-w' }, [cardTitle, cardBody], rect(0, 0, 300, 60));
  env = makeEngine([cardDiv]);
  blocks = env.engine.collectBlocks(env.body);
  assert.deepStrictEqual(elementsOf(blocks), [cardTitle, cardBody],
    '布局容器下与块级兄弟并列的 SPAN 应作为隐式叶子收集');
  assert.strictEqual(blocks[0].kind, 'implicit');
  assert.strictEqual(blocks[0].text, 'Card title');
  assert.strictEqual(blocks[1].kind, 'implicit');
  assert.strictEqual(blocks[1].text, 'Card body text');
  assert.strictEqual(env.engine.pickAtPoint(20, 10).element, cardTitle);
});

// ==================== 4. 全 div SPA + 容器保持 / 重置 / 禁区 / 重建 ====================

function buildSpaFixture() {
  const leafA = el('div', { id: 'spa-a' }, ['第一段文本'], rect(120, 180, 400, 24));
  const leafB = el('div', { id: 'spa-b' }, ['第二段文本'], rect(120, 220, 400, 24));
  const leafC = el('div', { id: 'spa-c' }, ['第三段文本'], rect(120, 260, 400, 24));
  const row = el('div', { id: 'spa-row' }, [leafA, leafB, leafC], rect(110, 170, 580, 200));
  const pre = el('pre', { id: 'spa-pre' }, ['code block'], rect(120, 300, 200, 24));
  const tip = el('span', { id: 'spa-tip', role: 'tooltip' }, ['tip'], rect(340, 300, 100, 20));
  const translated = el('p', { id: 'spa-translated', 'data-ai-translated': 'true' }, ['Old translated'], rect(120, 340, 200, 20));
  const img = el('img', { id: 'spa-img' }, [], rect(340, 340, 40, 24));
  const input = el('input', { id: 'spa-input' }, [], rect(120, 380, 80, 24));
  const layout = el('div', { id: 'spa-layout' }, [row, pre, tip, translated, img, input], rect(100, 160, 600, 300));
  const btn = el('button', { id: 'spa-btn' }, ['Copy'], rect(120, 110, 60, 24));
  const card = el('div', { id: 'spa-card' }, [btn, layout], rect(100, 100, 600, 400));
  const navLink = el('a', { id: 'spa-nav-link', href: '#nav' }, ['Nav'], rect(10, 8, 40, 24));
  const nav = el('nav', { id: 'spa-nav' }, [navLink], rect(0, 0, 1280, 40));
  const main = el('main', { id: 'app' }, [nav, card], rect(0, 0, 1280, 1000));
  const outside = el('p', { id: 'outside-p' }, ['Outside paragraph'], rect(100, 504, 400, 24));

  const env = makeEngine([main, outside], { bodyRect: rect(0, 0, 1280, 1000) });
  return Object.assign(env, {
    leafA, leafB, leafC, row, layout, card, main, nav, btn, pre, tip,
    translated, img, input, outside
  });
}

test('全 div SPA：只框叶子 div，主动放大到卡片，绝不框 main/body', () => {
  const fx = buildSpaFixture();
  const { engine } = fx;
  const blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [fx.leafA, fx.leafB, fx.leafC, fx.outside]);
  assert.strictEqual(blocks[0].kind, 'implicit');
  assert.deepStrictEqual(blocks[0].containers, [fx.card], 'layout/row/card 同块集去重保留最外层卡片');

  const selA = engine.pickAtPoint(200, 190);
  assert.strictEqual(selA.kind, 'block');
  assert.strictEqual(selA.element, fx.leafA);
  assert.strictEqual(selA.canExpand, true);
  assert.strictEqual(selA.canShrink, false);

  // 卡片 padding 留白 → 自动归属卡片容器选区（点击即批量翻译 3 个叶子块）
  const padSel = engine.pickAtPoint(130, 470);
  assert.strictEqual(padSel.kind, 'container');
  assert.strictEqual(padSel.element, fx.card);
  assert.deepStrictEqual(padSel.blocks, [fx.leafA, fx.leafB, fx.leafC]);
  const topPadSel = engine.pickAtPoint(650, 130);
  assert.strictEqual(topPadSel.kind, 'container');
  assert.strictEqual(topPadSel.element, fx.card);

  // 主动放大：一次跳到外层卡片，包含全部 3 个叶子
  const containerSel = engine.expandSelection(selA, +1);
  assert.strictEqual(containerSel.kind, 'container');
  assert.strictEqual(containerSel.element, fx.card);
  assert.strictEqual(containerSel.anchorBlock, fx.leafA);
  assert.strictEqual(containerSel.level, 1);
  assert.deepStrictEqual(containerSel.blocks, [fx.leafA, fx.leafB, fx.leafC]);
  assert.deepStrictEqual(containerSel.rect, rect(100, 100, 600, 400));
  assert.deepStrictEqual(containerSel.docRect, rect(100, 100, 600, 400));
  assert.strictEqual(containerSel.canExpand, false);
  assert.strictEqual(containerSel.canShrink, true);

  // 幂等：到顶再放大仍停在卡片；缩回原子块
  const again = engine.expandSelection(containerSel, +1);
  assert.strictEqual(again.kind, 'container');
  assert.strictEqual(again.level, 1);
  assert.strictEqual(again.element, fx.card);
  assert.strictEqual(engine.expandSelection(containerSel, 'shrink').element, fx.leafA);
  assert.strictEqual(engine.expandSelection(containerSel, 'shrink').kind, 'block');
  const shrinkBlock = engine.expandSelection(selA, -1);
  assert.strictEqual(shrinkBlock.kind, 'block');
  assert.strictEqual(shrinkBlock.element, fx.leafA);
  assert.strictEqual(shrinkBlock.canShrink, false);
  assert.strictEqual(engine.expandSelection(null, +1), null);
});

test('区域命中：文字命中单块，容器留白命中容器，容器外空白返回 null，禁区优先', () => {
  const fx = buildSpaFixture();
  const { engine } = fx;
  engine.collectBlocks(fx.body);
  const selA = engine.pickAtPoint(200, 190);
  const containerSel = engine.expandSelection(selA, +1);
  assert.ok(engine.isSelectionValid(containerSel));

  // 指针落在容器内子块文字上 → 指哪框哪，返回单块（不强行保持旧容器）
  const onChild = engine.pickAtPoint(200, 230, { currentSelection: containerSel });
  assert.strictEqual(onChild.kind, 'block');
  assert.strictEqual(onChild.element, fx.leafB);
  assert.strictEqual(onChild.level, 0);

  // 指针落在容器内空白（padding）→ 自动归属容器区域
  const onBlank = engine.pickAtPoint(130, 470, { currentSelection: containerSel });
  assert.strictEqual(onBlank.kind, 'container');
  assert.strictEqual(onBlank.element, fx.card);
  assert.deepStrictEqual(onBlank.blocks, [fx.leafA, fx.leafB, fx.leafC]);

  // 容器区域滚动后：视口矩形 = 文档矩形 - 当前 scroll，docRect 不变
  fx.state.scroll.y = 50;
  const regionAfterScroll = pickOverride(fx, fx.card, 130, 420);
  assert.strictEqual(regionAfterScroll.kind, 'container');
  assert.strictEqual(regionAfterScroll.element, fx.card);
  assert.strictEqual(regionAfterScroll.rect.top, 50);
  assert.strictEqual(regionAfterScroll.docRect.top, 100);
  fx.state.scroll.y = 0;

  // 容器外空白（含 24px 内与更远）不属于任何区域 → null
  assert.strictEqual(engine.pickAtPoint(715, 300, { currentSelection: containerSel }), null);
  assert.strictEqual(engine.pickAtPoint(730, 300, { currentSelection: containerSel }), null);

  // 命中容器外紧邻（4px）的另一个 block → 返回该 block 的 level-0（重置，不保持旧容器）
  const resetToOutside = engine.pickAtPoint(200, 506, { currentSelection: containerSel });
  assert.strictEqual(resetToOutside.kind, 'block');
  assert.strictEqual(resetToOutside.element, fx.outside);
  assert.strictEqual(resetToOutside.level, 0);

  // 容器内禁区：button / pre / role=tooltip / 已翻译 / 图片 / input
  // 即使已放大到容器，命中这些元素也必须立即返回 null（隐藏高亮），绝不返回容器
  const forbidden = [
    { name: 'button', element: fx.btn, x: 150, y: 122 },
    { name: 'pre', element: fx.pre, x: 170, y: 312 },
    { name: 'role=tooltip', element: fx.tip, x: 390, y: 310 },
    { name: 'data-ai-translated', element: fx.translated, x: 220, y: 350 },
    { name: 'img', element: fx.img, x: 360, y: 352 },
    { name: 'input', element: fx.input, x: 160, y: 392 }
  ];
  for (const item of forbidden) {
    const hit = engine.pickAtPoint(item.x, item.y, { currentSelection: containerSel });
    assert.strictEqual(hit, null, `${item.name} 位于已放大容器内时必须返回 null，不得保持容器`);
    const overrideHit = pickOverride(fx, item.element, 200, 230, { currentSelection: containerSel });
    assert.strictEqual(overrideHit, null, `${item.name}（直接顶层命中）不得吸附回容器`);
  }
  // 禁区检测不影响 expandSelection 本身
  const shrinkAfterForbidden = engine.expandSelection(containerSel, -1);
  assert.strictEqual(shrinkAfterForbidden.kind, 'block');
  assert.strictEqual(shrinkAfterForbidden.element, fx.leafA);

  // 快照重建后旧选区失效
  engine.collectBlocks(fx.body); // 即使 DOM 未变，快照重建也会作废旧选区
  assert.strictEqual(engine.isSelectionValid(containerSel), false, '重建快照后旧容器选区失效');
  assert.strictEqual(engine.isSelectionValid(selA), false, '重建快照后旧块选区失效');
  assert.strictEqual(engine.expandSelection(containerSel, +1), null);
  assert.strictEqual(engine.expandSelection(selA, +1), null);

  const freshFromChild = engine.pickAtPoint(200, 190, { currentSelection: containerSel });
  assert.strictEqual(freshFromChild.kind, 'block', '旧容器选区不再触发保持，命中子块返回新 level-0');
  assert.strictEqual(freshFromChild.element, fx.leafA);
  assert.ok(engine.isSelectionValid(freshFromChild));

  const blankAfterRebuild = engine.pickAtPoint(130, 470, { currentSelection: containerSel });
  assert.strictEqual(blankAfterRebuild.kind, 'container');
  assert.strictEqual(blankAfterRebuild.element, fx.card);

  // invalidate 后自动重新收集
  engine.invalidate();
  assert.deepStrictEqual(engine.getBlocks(), []);
  const autoSel = engine.pickAtPoint(200, 190);
  assert.ok(autoSel);
  assert.strictEqual(autoSel.element, fx.leafA);
  assert.ok(engine.isSelectionValid(autoSel));
});

// ==================== 5. 禁区与 8px 容差 ====================

test('禁区命中立即返回 null，不吸附邻近未翻译块', () => {
  const a = el('p', { id: 'a' }, ['First paragraph'], rect(100, 100, 400, 20));
  const forbiddenElements = [
    el('p', { id: 'tr-true', 'data-ai-translated': 'true' }, ['Translated'], rect(600, 100, 100, 20)),
    el('p', { id: 'tr-pending', 'data-ai-translated': 'pending' }, ['Pending'], rect(600, 130, 100, 20)),
    el('div', { id: 'tr-class', class: 'ai-translation' }, ['译文'], rect(600, 160, 100, 20)),
    el('img', { id: 'tr-img' }, [], rect(600, 190, 40, 20)),
    el('canvas', { id: 'tr-canvas' }, [], rect(600, 220, 40, 20)),
    el('video', { id: 'tr-video' }, [], rect(600, 250, 40, 20)),
    el('pre', { id: 'tr-pre' }, ['code'], rect(600, 280, 100, 20)),
    el('button', { id: 'tr-btn' }, ['Button'], rect(600, 310, 60, 20)),
    el('div', { id: 'tr-editable', contenteditable: 'true' }, ['Editable'], rect(600, 340, 100, 20)),
    el('p', { id: 'tr-role-tab', role: 'tab' }, ['Tab'], rect(600, 370, 60, 20)),
    el('div', { id: 'tr-role-switch', role: 'switch' }, ['Switch'], rect(600, 400, 60, 20)),
    el('div', { id: 'tr-role-checkbox', role: 'checkbox' }, ['Check'], rect(600, 430, 60, 20)),
    el('div', { id: 'tr-role-menu', role: 'menu' }, ['Menu'], rect(600, 460, 60, 20)),
    el('div', { id: 'tr-role-toolbar', role: 'toolbar' }, ['Toolbar'], rect(600, 490, 60, 20))
  ];
  const fx = makeEngine([a, ...forbiddenElements]);
  const { engine } = fx;
  const blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [a]);

  // 光标坐标落在另一个未翻译块 a 内部：若吸附近邻块就会误命中 a
  for (const target of forbiddenElements) {
    assert.strictEqual(
      pickOverride(fx, target, 200, 110),
      null,
      `${target.getAttribute('id')} 命中禁区必须返回 null`
    );
  }
  assert.strictEqual(engine.pickAtPoint(200, 110).element, a, '正常命中段落');
  assert.strictEqual(pickOverride(fx, null, 200, 110), null, 'hitTest 为 null 返回 null');
});

test('8px 行间垂直容差：缝隙命中最近块，大间距/水平外/超界返回空', () => {
  const a = el('p', { id: 'a' }, ['First paragraph'], rect(100, 100, 400, 20));
  const b = el('p', { id: 'b' }, ['Second paragraph'], rect(100, 126, 400, 20));
  const c = el('p', { id: 'c' }, ['Third paragraph'], rect(100, 170, 400, 20));
  const d = el('p', { id: 'd' }, ['Boundary block'], rect(100, 300, 400, 20));
  const fx = makeEngine([a, b, c, d]);
  const { engine } = fx;
  engine.collectBlocks(fx.body);

  // a bottom 120, b top 126：6px 缝隙，中点等距 → 取文档顺序靠前 a
  assert.strictEqual(engine.pickAtPoint(200, 123).element, a);
  assert.strictEqual(engine.pickAtPoint(200, 124).element, b);
  // 24px 大留白（b bottom 146, c top 170）→ null
  assert.strictEqual(engine.pickAtPoint(200, 158), null);
  // x 在块水平范围外，即使 dy=0 也不命中
  assert.strictEqual(engine.pickAtPoint(600, 110), null);
  // 边界：8px 命中，8.1px 不命中
  assert.strictEqual(engine.pickAtPoint(200, 292).element, d);
  assert.strictEqual(engine.pickAtPoint(200, 291.9), null);
});

// ==================== 6. 折叠 details / 附属控件 / 隐藏样式 / aria ====================

test('折叠 <details>：只收集 summary，展开后内部段落参与并可升级', () => {
  const summary = el('summary', { id: 'det-sum' }, ['Summary title'], rect(110, 110, 300, 24));
  const hiddenP = el('p', { id: 'det-p' }, ['Hidden content'], rect(110, 150, 300, 24));
  const details = el('details', { id: 'det' }, [summary, hiddenP], rect(100, 100, 400, 100));
  const fx = makeEngine([details]);
  const { engine } = fx;

  let blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [summary]);
  assert.strictEqual(blocks[0].kind, 'explicit');
  assert.strictEqual(blocks[0].text, 'Summary title');
  assert.strictEqual(engine.pickAtPoint(200, 120).element, summary);
  assert.strictEqual(engine.pickAtPoint(200, 162), null, '折叠态内部段落悬停不出框');
  assert.strictEqual(engine.expandSelection(engine.pickAtPoint(200, 120), +1).canExpand, false,
    '折叠态只有 1 个块，details 不可升级');

  // 展开
  details.attrs.open = '';
  blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [summary, hiddenP]);
  const summarySel = engine.pickAtPoint(200, 120);
  assert.strictEqual(summarySel.element, summary);
  const expanded = engine.expandSelection(summarySel, +1);
  assert.strictEqual(expanded.kind, 'container');
  assert.strictEqual(expanded.element, details);
  assert.deepStrictEqual(expanded.blocks, [summary, hiddenP]);
  assert.strictEqual(engine.pickAtPoint(200, 162).element, hiddenP);

  // 重新折叠
  delete details.attrs.open;
  blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [summary]);
  assert.strictEqual(engine.pickAtPoint(200, 162), null);
});

test('混合附属控件与屏幕阅读器隐藏样式在提取/收集中被剔除，1px 盒等隐藏叶子不出框', () => {
  const mixP = el('p', { id: 'mix' }, [
    'Body text ',
    el('button', { id: 'mix-btn' }, ['Copy'], rect(200, 100, 50, 24)),
    el('span', { id: 'mix-sr', class: 'sr-only' }, ['Screen tip'], rect(260, 100, 80, 20))
  ], rect(100, 100, 500, 24));

  const clipSpan = el('span', { id: 'hs-clip' }, ['Clipped tip'], rect(100, 150, 50, 20), { clip: 'rect(0,0,0,0)' });
  const clipPathSpan = el('span', { id: 'hs-clip-path' }, ['ClipPath tip'], rect(160, 150, 50, 20), { clipPath: 'inset(50%)' });
  const fontSpan = el('span', { id: 'hs-font' }, ['Font tip'], rect(220, 150, 50, 20), { fontSize: '0px' });
  const colorSpan = el('span', { id: 'hs-color' }, ['Color tip'], rect(280, 150, 50, 20), { color: 'transparent' });
  const rgbaSpan = el('span', { id: 'hs-rgba' }, ['RGBA tip'], rect(340, 150, 50, 20), { color: 'rgba(0, 0, 0, 0)' });
  const onePxSpan = el('span', { id: 'hs-1px' }, ['One pixel tip'], rect(400, 150, 1, 1));
  const visibleSpan = el('span', { id: 'hs-visible' }, ['Visible text'], rect(420, 150, 120, 20));
  const hiddenStyles = el('div', { id: 'hidden-styles' }, [
    clipSpan, clipPathSpan, fontSpan, colorSpan, rgbaSpan, onePxSpan, visibleSpan
  ], rect(100, 150, 500, 80));

  const dcP = el('p', { id: 'dc-p' }, ['可见正文'], rect(100, 250, 400, 24));
  const displayContents = el('div', { id: 'dc', style: 'display:contents' }, [dcP], rect(0, 0, 0, 0), { display: 'contents' });

  const fs0Span = el('span', { id: 'fs0-span' }, ['可见'], rect(110, 290, 80, 20), { fontSize: '16px' });
  const fs0Div = el('div', { id: 'fs0' }, [fs0Span], rect(100, 290, 400, 24), { fontSize: '0px' });

  const transEm = el('em', { id: 'trans-em' }, ['有色'], rect(120, 330, 50, 20), { color: 'rgb(0, 0, 0)' });
  const transSpan = el('span', { id: 'trans-span' }, [transEm], rect(110, 330, 100, 20), { color: 'transparent' });
  const transP = el('p', { id: 'trans-p' }, [transSpan], rect(100, 330, 400, 24));

  const fs0None = el('div', { id: 'fs0-none' }, ['无覆盖文字'], rect(100, 370, 400, 24), { fontSize: '0px' });

  const fx = makeEngine([mixP, hiddenStyles, displayContents, fs0Div, transP, fs0None]);
  const { engine } = fx;

  const blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(
    elementsOf(blocks),
    [mixP, hiddenStyles, dcP, fs0Span, transP],
    '可见正文块被收集：混合控件段、隐藏样式容器、display:contents 下 p、font-size 0 下可见 span、透明父下有色 em'
  );

  assert.strictEqual(blockOf(engine, mixP).text, 'Body text');
  assert.strictEqual(blockOf(engine, hiddenStyles).text, 'Visible text');
  assert.strictEqual(blockOf(engine, fs0Span).text, '可见');
  assert.strictEqual(blockOf(engine, transP).text, '有色');
  assert.strictEqual(blockOf(engine, dcP).text, '可见正文');

  // 控件与 sr-only 子树在命中时返回 null
  assert.strictEqual(engine.pickAtPoint(225, 112), null, '段落旁按钮不出框');
  assert.strictEqual(engine.pickAtPoint(280, 110), null, '段落旁 sr-only 文案不出框');
  assert.strictEqual(engine.pickAtPoint(150, 112).element, mixP);
  assert.strictEqual(engine.pickAtPoint(125, 160), null, 'clip 隐藏叶子不出框');
  assert.strictEqual(engine.pickAtPoint(400.5, 150.5), null, '1px 微盒隐藏叶子不出框');
  assert.strictEqual(engine.pickAtPoint(480, 160).element, hiddenStyles, '可见 span 命中容器块');
  assert.strictEqual(engine.pickAtPoint(150, 300).element, fs0Span);
  assert.strictEqual(engine.pickAtPoint(200, 380), null, 'font-size 0 无覆盖文字叶子不出框');

  // 隐藏样式逐项 extractText 为空
  for (const hiddenEl of [clipSpan, clipPathSpan, fontSpan, colorSpan, rgbaSpan, onePxSpan, fs0None]) {
    const res = engine.extractText(hiddenEl);
    assert.strictEqual(res.text, '', `${hiddenEl.getAttribute('id')} 应被判定为隐藏`);
    assert.strictEqual(res.translatable, false);
  }
  assert.strictEqual(engine.extractText(visibleSpan).text, 'Visible text');
  assert.strictEqual(engine.extractText(displayContents).text, '可见正文',
    'display:contents 包装 0×0 不剪枝，仍提取内部可见正文');
  assert.strictEqual(engine.extractText(transSpan).text, '有色',
    '透明色父元素的子元素显式覆盖颜色后仍可提取');
  assert.strictEqual(engine.extractText(transP).text, '有色');
});

test('aria-labelledby / aria-describedby：O(1) 查表排除被引用子树，属性变更后重建生效', () => {
  const infoBtn = el('button', { id: 'aria-btn', 'aria-labelledby': 'tip-a' }, ['Icon'], rect(100, 100, 60, 24));
  const saveBtn = el('button', { id: 'aria-btn2', 'aria-describedby': 'tip-desc' }, ['Save'], rect(170, 100, 60, 24));
  const tipA = el('span', { id: 'tip-a' }, ['Tip A'], rect(100, 140, 80, 20));
  const tipB = el('span', { id: 'tip-b' }, ['Tip B'], rect(190, 140, 80, 20));
  const tipDesc = el('span', { id: 'tip-desc' }, ['Tip Desc'], rect(280, 140, 80, 20));
  const tipExtra = el('span', { id: 'tip-extra' }, ['Extra'], rect(370, 140, 80, 20));
  const ariaP = el('p', { id: 'aria-p' }, [tipA, tipB, tipDesc, tipExtra], rect(100, 140, 400, 24));
  const fx = makeEngine([infoBtn, saveBtn, ariaP]);
  const { engine } = fx;

  // 从未 collectBlocks 的引擎实例调用 extractText 也会惰性扫描 aria 引用
  const lazyBtn = el('button', { 'aria-labelledby': 'lazy-tip' }, ['Icon']);
  const lazyTip = el('span', { id: 'lazy-tip' }, ['Lazy tip']);
  const lazyEnv = makeEngine([lazyBtn, lazyTip]);
  assert.strictEqual(lazyEnv.engine.extractText(lazyTip).text, '', '惰性扫描也识别 aria-labelledby 引用');

  let blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [ariaP]);
  let text = blockOf(engine, ariaP).text;
  assert.ok(text.includes('Tip B'));
  assert.ok(text.includes('Extra'));
  assert.ok(!text.includes('Tip A'));
  assert.ok(!text.includes('Tip Desc'));
  assert.strictEqual(engine.extractText(tipA).text, '');
  assert.strictEqual(engine.extractText(tipDesc).text, '');
  assert.strictEqual(engine.pickAtPoint(120, 150), null, 'aria 引用的目标文本悬停不出框');

  // 把引用改到另一组 id：重建后新目标被排除、旧目标恢复
  infoBtn.attrs['aria-labelledby'] = 'tip-b';
  saveBtn.attrs['aria-describedby'] = 'tip-extra';
  blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [ariaP]);
  text = blockOf(engine, ariaP).text;
  assert.ok(text.includes('Tip A'));
  assert.ok(text.includes('Tip Desc'));
  assert.ok(!text.includes('Tip B'));
  assert.ok(!text.includes('Extra'));
  assert.strictEqual(engine.extractText(tipA).text, 'Tip A');
  assert.strictEqual(engine.extractText(tipB).text, '');
  assert.strictEqual(engine.pickAtPoint(210, 150), null, '新引用目标悬停不出框');
  assert.strictEqual(engine.pickAtPoint(120, 150).element, ariaP, '旧目标恢复后可命中正文');
});

// ==================== 7. 纯代码 / 混合代码 / 自然语言校验 / 文本节点更新 ====================

test('纯代码单元格不发候选，混合行内代码保留占位符；自然语言校验覆盖多语言与边界', () => {
  const codeEl = el('code', { id: 'code-el' }, ['npx transitions-agent'], rect(100, 100, 200, 40));
  const codeTd = el('td', { id: 'code-td' }, [codeEl], rect(100, 100, 200, 40));
  const mixedCode = el('code', { id: 'mixed-code' }, ['npm install'], rect(340, 110, 60, 16));
  const mixedTd = el('td', { id: 'mixed-td' }, ['Run ', mixedCode, ' to start.'], rect(310, 100, 300, 40));
  const row = el('tr', {}, [codeTd, mixedTd], rect(100, 100, 510, 40));
  const table = el('table', { id: 'tbl' }, [row], rect(100, 100, 510, 40));

  const pre = el('pre', { id: 'pre' }, [el('code', { id: 'pre-code' }, ['block code'], rect(50, 350, 300, 40))], rect(50, 350, 300, 40));
  const preWrapP = el('p', { id: 'pre-wrap-p' }, ['Visible paragraph'], rect(50, 300, 300, 24));
  const preWrap = el('div', { id: 'pre-wrap' }, [preWrapP, pre], rect(50, 300, 300, 100));

  const nlCases = [
    { id: 'nl-num', text: '123-456', translatable: false, letters: 0 },
    { id: 'nl-punct', text: '!!!', translatable: false, letters: 0 },
    { id: 'nl-a', text: 'a', translatable: false, letters: 1 },
    { id: 'nl-cn1', text: '标', translatable: false, letters: 1 },
    { id: 'nl-cn2', text: '标签', translatable: true, letters: 2 },
    { id: 'nl-jp', text: '日本語', translatable: true, letters: 3 },
    { id: 'nl-ru', text: 'Привет', translatable: true, letters: 6 },
    { id: 'nl-empty', text: '   ', translatable: false, letters: 0 }
  ];
  const nlNodes = nlCases.map((c, i) => el('p', { id: c.id }, [c.text], rect(0, 500 + i * 30, 300, 20)));
  const nlCodeOnly = el('p', { id: 'nl-code' }, [el('code', {}, ['x'])], rect(0, 800, 300, 20));

  const fx = makeEngine([table, preWrap, ...nlNodes, nlCodeOnly]);
  const { engine } = fx;

  const blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [mixedTd, preWrapP, nlNodes[4], nlNodes[5], nlNodes[6]],
    '纯代码/纯数字/标点/单字母单字不进入候选；预格式 pre 跳过');

  const pureExtract = engine.extractText(codeTd);
  assert.strictEqual(pureExtract.text, '[[c0]]');
  assert.deepStrictEqual(pureExtract.codeFragments, ['npx transitions-agent']);
  assert.strictEqual(pureExtract.naturalLetters, 0);
  assert.strictEqual(pureExtract.translatable, false);

  const mixedExtract = engine.extractText(mixedTd);
  assert.strictEqual(mixedExtract.text, 'Run [[c0]] to start.');
  assert.deepStrictEqual(mixedExtract.codeFragments, ['npm install']);
  assert.strictEqual(mixedExtract.translatable, true);

  assert.strictEqual(engine.extractText(pre).text, '');
  assert.strictEqual(engine.extractText(pre.childNodes[0]).text, '', 'pre 内 code 整块跳过');
  assert.strictEqual(engine.pickAtPoint(200, 120), null, '纯代码单元格悬停不出框');
  assert.strictEqual(engine.pickAtPoint(450, 120).element, mixedTd, '混合代码单元格可命中');

  for (const item of nlCases) {
    const node = nlNodes.find((n) => n.getAttribute('id') === item.id);
    const res = engine.extractText(node);
    assert.strictEqual(res.naturalLetters, item.letters, `${item.id} naturalLetters`);
    assert.strictEqual(res.translatable, item.translatable, `${item.id} translatable`);
  }
  const codeOnlyExtract = engine.extractText(nlCodeOnly);
  assert.strictEqual(codeOnlyExtract.text, '[[c0]]');
  assert.strictEqual(codeOnlyExtract.translatable, false);
});

test('修改文本节点 nodeValue 后重建快照，候选与文本同步更新', () => {
  const liveNum = el('p', { id: 'live-num' }, ['123'], rect(100, 100, 300, 24));
  const liveSpan = el('span', { id: 'live-span' }, ['###'], rect(100, 140, 80, 20));
  const liveCode = el('code', { id: 'live-code' }, ['npx foo'], rect(200, 142, 60, 16));
  const liveMix = el('p', { id: 'live-mix' }, [liveSpan, ' ', liveCode], rect(100, 140, 400, 24));
  const fx = makeEngine([liveNum, liveMix]);
  const { engine } = fx;

  let blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [], '纯数字与纯占位符块不进入候选');

  // 直接改 Text 节点值（不产生 childList 变更）
  liveSpan.childNodes[0].nodeValue = 'Run the app';
  blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [liveMix]);
  const mixBlock = blocks[0];
  assert.strictEqual(mixBlock.text, 'Run the app [[c0]]');
  assert.deepStrictEqual(mixBlock.codeFragments, ['npx foo']);
  assert.strictEqual(mixBlock.naturalLetters, 9);

  // 混合 → 纯代码：候选消失
  liveSpan.childNodes[0].nodeValue = '###';
  blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), []);

  // 纯数字 → 自然语言
  liveNum.childNodes[0].nodeValue = 'Hello world';
  blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [liveNum]);
  assert.strictEqual(blocks[0].text, 'Hello world');
  assert.strictEqual(blocks[0].naturalLetters, 10);

  // 自然语言 → 纯标点
  liveNum.childNodes[0].nodeValue = '!!!';
  blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), []);
});

// ==================== 8. 废除 tooltip 几何一刀切 ====================

test('可见的小尺寸绝对/固定定位卡片放行；语义 tooltip/隐藏仍排除', () => {
  const absCard = el('div', { id: 'abs-card', style: 'position:absolute' }, ['Release v2 is out'], rect(50, 50, 180, 32), { position: 'absolute' });
  const roleTooltip = el('div', { id: 'abs-tooltip-role', role: 'tooltip' }, ['Release v2 is out'], rect(250, 50, 180, 32), { position: 'absolute' });
  const compTooltip = el('div', { id: 'abs-tooltip-comp', 'data-component': 'Tooltip' }, ['Release v2 is out'], rect(450, 50, 180, 32), { position: 'absolute' });
  const classTooltip = el('div', { id: 'abs-tooltip-class', class: 'foo tooltip-bar' }, ['Release v2 is out'], rect(650, 50, 180, 32), { position: 'absolute' });
  const infoBtn = el('button', { id: 'tip-src', 'aria-describedby': 'tip-desc' }, ['Info'], rect(850, 50, 60, 24));
  const tipDesc = el('span', { id: 'tip-desc' }, ['Release v2 is out'], rect(50, 100, 180, 32));
  const opacityZero = el('div', { id: 'opacity-zero' }, ['Release v2 is out'], rect(250, 100, 180, 32), { opacity: '0' });
  const fixedSmall = el('div', { id: 'fixed-small', style: 'position:fixed' }, ['Release v2 is out'], rect(450, 100, 180, 32), { position: 'fixed' });

  const fx = makeEngine([absCard, roleTooltip, compTooltip, classTooltip, infoBtn, tipDesc, opacityZero, fixedSmall]);
  const { engine } = fx;
  const blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [absCard, fixedSmall],
    '无 tooltip 语义的正常小卡片必须进入候选；role/data-component/class/aria 引用/opacity:0 排除');

  assert.strictEqual(blocks[0].fixedAnchored, false);
  assert.strictEqual(blocks[1].fixedAnchored, true);
  assert.strictEqual(engine.pickAtPoint(100, 66).element, absCard);
  assert.strictEqual(engine.pickAtPoint(500, 116).element, fixedSmall);

  assert.strictEqual(engine.pickAtPoint(300, 66), null, 'role=tooltip 不出框');
  assert.strictEqual(engine.pickAtPoint(500, 66), null, 'data-component=Tooltip 不出框');
  assert.strictEqual(engine.pickAtPoint(700, 66), null, 'tooltip 类名不出框');
  assert.strictEqual(engine.pickAtPoint(100, 116), null, 'aria-describedby 目标不出框');
  assert.strictEqual(pickOverride(fx, opacityZero, 300, 116), null, 'opacity:0 子树不出框');
});

// ==================== 9. fixed 祖先上下文与滚动对齐 ====================

test('fixed 祖先上下文：块自身 static 仍按视口坐标命中，滚动后普通块按文档坐标换算', () => {
  const fp = el('p', { id: 'fp' }, ['Fixed card text'], rect(910, 120, 180, 24));
  const fixedCard = el('div', { id: 'fixed-card' }, [fp], rect(900, 100, 200, 150));
  const fixedWrap = el('div', { id: 'fixed-wrap', style: 'position:fixed' }, [fixedCard], rect(900, 100, 200, 150), { position: 'fixed' });
  const normalP = el('p', { id: 'normal-p' }, ['Normal paragraph'], rect(100, 400, 400, 24));
  const fx = makeEngine([fixedWrap, normalP], { bodyRect: rect(0, 0, 1280, 2000) });
  const { engine, state } = fx;

  let blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [fp, normalP]);
  const fpBlock = blockOf(engine, fp);
  const normalBlock = blockOf(engine, normalP);
  assert.strictEqual(fpBlock.fixedAnchored, true, '块自身 computed position 是 static，但祖先 fixed');
  assert.deepStrictEqual(fpBlock.rect, rect(910, 120, 180, 24), 'fixed 块存视口矩形');
  assert.strictEqual(normalBlock.fixedAnchored, false);
  assert.deepStrictEqual(normalBlock.rect, rect(100, 400, 400, 24), '普通块存文档坐标');

  // 滚动 200px（不 refreshRects）：hitTest 桩仍按当前视口几何命中
  state.scroll.y = 200;
  normalP.rect = rect(100, 200, 400, 24); // 浏览器中普通块 clientRect 随滚动上移

  let sel = engine.pickAtPoint(1000, 132);
  assert.strictEqual(sel.element, fp);
  assert.strictEqual(sel.rect.top, 120, 'fixed 块的视口矩形不随 scroll 偏移');
  assert.strictEqual(sel.docRect.top, 320, 'fixed 块 docRect = 视口矩形 + 当前 scroll');

  sel = engine.pickAtPoint(200, 212);
  assert.strictEqual(sel.element, normalP);
  assert.strictEqual(sel.rect.top, 200, '普通块视口矩形 = 存储文档矩形 - 当前 scroll');
  assert.strictEqual(sel.docRect.top, 400);

  // 滚动后 8px 容差仍分别按视口/fixed 坐标工作
  const fixedTolerance = pickOverride(fx, fx.body, 1000, 148);
  assert.strictEqual(fixedTolerance.element, fp, 'fixed 块按视口 y 做 8px 容差命中');
  const normalTolerance = pickOverride(fx, fx.body, 200, 194);
  assert.strictEqual(normalTolerance.element, normalP, '普通块按文档 y 做 8px 容差命中');
  assert.strictEqual(normalTolerance.rect.top, 200);

  // refreshRects：重新确定 fixed 上下文与矩形；跳过已脱离 DOM 的块
  engine.refreshRects();
  blocks = engine.getBlocks();
  const fpAfter = blocks.find((b) => b.element === fp);
  const normalAfter = blocks.find((b) => b.element === normalP);
  assert.strictEqual(fpAfter.fixedAnchored, true);
  assert.deepStrictEqual(fpAfter.rect, rect(910, 120, 180, 24));
  assert.strictEqual(normalAfter.fixedAnchored, false);
  assert.strictEqual(normalAfter.rect.top, 400, 'refreshRects 用当前 scroll 重新换算文档坐标');

  // 脱离 DOM 的块：refreshRects 跳过，不把旧 rect 覆盖为零
  normalP.isConnected = false;
  normalP.rect = rect(0, 0, 0, 0);
  engine.refreshRects();
  const detachedBlock = engine.getBlocks().find((b) => b.element === normalP);
  assert.strictEqual(detachedBlock.rect.top, 400, 'isConnected=false 的块保留旧矩形');
  normalP.isConnected = true;
});

// ==================== 10. 容器上限 / 外壳 / 去重 / TD 多段落 ====================

test('可升级容器边界：2..30 个块、1 与 31 不可升级', () => {
  // 2 块 → 可升级
  const c2 = el('div', { id: 'c2' }, [
    el('p', { id: 'p1' }, ['First block'], rect(0, 0, 300, 20)),
    el('p', { id: 'p2' }, ['Second block'], rect(0, 30, 300, 20))
  ], rect(0, 0, 300, 60));
  let env = makeEngine([c2]);
  let blocks = env.engine.collectBlocks(env.body);
  assert.deepStrictEqual(blocks[0].containers, [c2]);
  const exp2 = env.engine.expandSelection(env.engine.pickAtPoint(50, 10), +1);
  assert.strictEqual(exp2.kind, 'container');
  assert.strictEqual(exp2.element, c2);
  assert.deepStrictEqual(exp2.blocks, [c2.childNodes[0], c2.childNodes[1]]);

  // 1 块 → 不可升级
  const onlyP = el('p', { id: 'only' }, ['Only block'], rect(0, 0, 300, 20));
  const b1 = el('blockquote', { id: 'b1' }, [onlyP], rect(0, 0, 300, 20));
  env = makeEngine([b1]);
  blocks = env.engine.collectBlocks(env.body);
  assert.deepStrictEqual(blocks[0].containers, [], '只有 1 个块的容器不可升级');
  assert.strictEqual(env.engine.expandSelection(env.engine.pickAtPoint(50, 10), +1).level, 0);

  // 30 块 → 可升级
  const items30 = [];
  for (let i = 0; i < 30; i++) items30.push(el('li', { id: 'i30-' + i }, ['Item ' + i], rect(0, i * 24, 300, 24)));
  const u30 = el('ul', { id: 'u30' }, items30, rect(0, 0, 300, 720));
  env = makeEngine([u30]);
  blocks = env.engine.collectBlocks(env.body);
  assert.strictEqual(blocks.length, 30);
  assert.deepStrictEqual(blocks[0].containers, [u30]);
  const exp30 = env.engine.expandSelection(env.engine.pickAtPoint(50, 10), +1);
  assert.strictEqual(exp30.kind, 'container');
  assert.strictEqual(exp30.blocks.length, 30);

  // 31 块 → 不可升级
  const items31 = [];
  for (let i = 0; i < 31; i++) items31.push(el('li', { id: 'i31-' + i }, ['Item ' + i], rect(0, i * 24, 300, 24)));
  const u31 = el('ul', { id: 'u31' }, items31, rect(0, 0, 300, 744));
  env = makeEngine([u31]);
  blocks = env.engine.collectBlocks(env.body);
  assert.strictEqual(blocks.length, 31);
  assert.deepStrictEqual(blocks[0].containers, [], '超过 30 个块的容器不可升级');
  assert.strictEqual(env.engine.expandSelection(env.engine.pickAtPoint(50, 10), +1).level, 0);
});

test('长 README：正文 article 超过 30 块仍可升级到整篇（含 tablist 的外层卡片仍排除）', () => {
  const paras = [];
  for (let i = 0; i < 40; i++) {
    paras.push(el('p', { id: 'rp-' + i }, ['Readme paragraph number ' + i + ' with enough content.'],
      rect(10, 90 + i * 30, 600, 24)));
  }
  const article = el('article', { id: 'readme-body' }, paras, rect(0, 80, 700, 1300));
  const wrap = el('div', { id: 'readme-wrap' }, [article], rect(0, 80, 700, 1300));
  const tabs = el('div', { id: 'readme-tabs', role: 'tablist' }, [
    el('a', { id: 'readme-tab', role: 'tab', href: '#readme' }, ['README'], rect(10, 10, 80, 20))
  ], rect(0, 0, 700, 40));
  const button = el('button', { id: 'readme-copy' }, ['Copy'], rect(600, 10, 60, 24));
  const card = el('div', { id: 'readme-card' }, [tabs, button, wrap], rect(0, 0, 720, 1400));

  const fx = makeEngine([card], { bodyRect: rect(0, 0, 1280, 1600) });
  const blocks = fx.engine.collectBlocks(fx.body);
  assert.strictEqual(blocks.length, 40);
  const firstBlock = blockOf(fx.engine, paras[0]);
  assert.deepStrictEqual(firstBlock.containers, [article],
    '超过 30 块的正文 article 仍入容器链；含 tablist 的外层卡片与同块集包装 div 被排除');
  const picked = fx.engine.pickAtPoint(50, 100);
  assert.strictEqual(picked.element, paras[0]);
  const expanded = fx.engine.expandSelection(picked, +1);
  assert.strictEqual(expanded.kind, 'container');
  assert.strictEqual(expanded.element, article);
  assert.strictEqual(expanded.blocks.length, 40);
  assert.strictEqual(expanded.canExpand, false);
  assert.strictEqual(fx.engine.expandSelection(expanded, -1).element, paras[0]);
});

test('容器外壳排除：含 nav/tablist/站点 header 的祖先不可升级，普通 header 不阻止升级', () => {
  const i1a = el('p', { id: 'i1a' }, ['Alpha one'], rect(0, 100, 300, 20));
  const i1b = el('p', { id: 'i1b' }, ['Beta two'], rect(0, 130, 300, 20));
  const inner1 = el('div', { id: 'inner1' }, [i1a, i1b], rect(0, 100, 300, 60));
  const outerNav = el('div', { id: 'outer-nav' }, [
    el('nav', { id: 'inner-nav' }, [el('a', { href: '#home' }, ['Home'], rect(0, 0, 60, 20))], rect(0, 0, 300, 40)),
    inner1
  ], rect(0, 0, 300, 200));

  const i2a = el('p', { id: 'i2a' }, ['Gamma one'], rect(0, 100, 300, 20));
  const i2b = el('p', { id: 'i2b' }, ['Delta two'], rect(0, 130, 300, 20));
  const inner2 = el('div', { id: 'inner2' }, [i2a, i2b], rect(0, 100, 300, 60));
  const outerTab = el('div', { id: 'outer-tab' }, [
    el('div', { id: 'tabs', role: 'tablist' }, [el('a', { role: 'tab', href: '#' }, ['Tab'], rect(0, 0, 60, 20))], rect(0, 0, 300, 40)),
    inner2
  ], rect(0, 300, 300, 200));

  const i3a = el('p', { id: 'i3a' }, ['Epsilon one'], rect(0, 100, 300, 20));
  const i3b = el('p', { id: 'i3b' }, ['Zeta two'], rect(0, 130, 300, 20));
  const inner3 = el('div', { id: 'inner3' }, [i3a, i3b], rect(0, 100, 300, 60));
  const outerHdr = el('div', { id: 'outer-hdr' }, [
    el('header', { id: 'site-hdr' }, [
      el('nav', { id: 'hdr-nav' }, [el('a', { href: '#h' }, ['Home'], rect(0, 0, 60, 20))], rect(0, 0, 300, 40))
    ], rect(0, 0, 300, 40)),
    inner3
  ], rect(0, 600, 300, 200));

  const plainTitle = el('h1', { id: 'plain-title' }, ['Plain title'], rect(0, 900, 300, 24));
  const i4a = el('p', { id: 'i4a' }, ['Eta one'], rect(0, 940, 300, 20));
  const i4b = el('p', { id: 'i4b' }, ['Theta two'], rect(0, 970, 300, 20));
  const inner4 = el('div', { id: 'inner4' }, [i4a, i4b], rect(0, 940, 300, 60));
  const outerPlain = el('div', { id: 'outer-plain' }, [
    el('header', { id: 'plain-hdr' }, [plainTitle], rect(0, 900, 300, 40)),
    inner4
  ], rect(0, 900, 300, 200));

  const fx = makeEngine([outerNav, outerTab, outerHdr, outerPlain]);
  const { engine } = fx;
  engine.collectBlocks(fx.body);

  assert.deepStrictEqual(blockOf(engine, i1a).containers, [inner1], '含 nav 的外层容器被排除');
  assert.deepStrictEqual(blockOf(engine, i2a).containers, [inner2], '含 role=tablist 的外层容器被排除');
  assert.deepStrictEqual(blockOf(engine, i3a).containers, [inner3], '含站点级 header 的外层容器被排除');
  assert.deepStrictEqual(blockOf(engine, i4a).containers, [inner4, outerPlain],
    '普通 header（无 nav/无 role）不阻止容器升级');
  assert.ok(blockOf(engine, plainTitle), '普通 header 内 h1 照常收集');
  assert.deepStrictEqual(blockOf(engine, plainTitle).containers, [outerPlain]);
  assert.ok(!blockOf(engine, i1a).containers.includes(fx.body), 'body 永不出现在容器链');
});

test('容器外壳排除：后代含 <main> 或 [role=main] 的容器不可升级，内部卡片保留', () => {
  // <div id="app"><main><div id="card"><p>×2</p></div></main></div>
  const p1 = el('p', { id: 'm-p1' }, ['Main para one'], rect(10, 10, 300, 20));
  const p2 = el('p', { id: 'm-p2' }, ['Main para two'], rect(10, 40, 300, 20));
  const card = el('div', { id: 'm-card' }, [p1, p2], rect(0, 0, 500, 200));
  const main = el('main', { id: 'm-main' }, [card], rect(0, 0, 800, 500));
  const app = el('div', { id: 'm-app' }, [main], rect(0, 0, 1000, 800));

  const fxMain = makeEngine([app], { bodyRect: rect(0, 0, 1000, 800) });
  fxMain.engine.collectBlocks(fxMain.body);
  assert.deepStrictEqual(blockOf(fxMain.engine, p1).containers, [card],
    '<main> 祖先外壳不可升级，同块集去重后保留内部卡片而非 app');
  assert.ok(!blockOf(fxMain.engine, p1).containers.includes(app));
  assert.ok(!blockOf(fxMain.engine, p1).containers.includes(main));
  const expandedMain = fxMain.engine.expandSelection(fxMain.engine.pickAtPoint(50, 15), +1);
  assert.strictEqual(expandedMain.kind, 'container');
  assert.strictEqual(expandedMain.element, card);
  assert.deepStrictEqual(expandedMain.blocks, [p1, p2]);
  assert.strictEqual(expandedMain.canExpand, false);

  // <div id="app"><div role="main"><div id="card"><p>×2</p></div></div></div>
  const rp1 = el('p', { id: 'rm-p1' }, ['Role main one'], rect(10, 10, 300, 20));
  const rp2 = el('p', { id: 'rm-p2' }, ['Role main two'], rect(10, 40, 300, 20));
  const rcard = el('div', { id: 'rm-card' }, [rp1, rp2], rect(0, 0, 500, 200));
  const roleMain = el('div', { id: 'rm-main', role: 'main' }, [rcard], rect(0, 0, 800, 500));
  const app2 = el('div', { id: 'rm-app' }, [roleMain], rect(0, 0, 1000, 800));

  const fxRole = makeEngine([app2], { bodyRect: rect(0, 0, 1000, 800) });
  fxRole.engine.collectBlocks(fxRole.body);
  assert.deepStrictEqual(blockOf(fxRole.engine, rp1).containers, [rcard],
    '[role=main] 祖先外壳不可升级，同块集去重后保留内部卡片而非 app');
  assert.ok(!blockOf(fxRole.engine, rp1).containers.includes(app2));
  assert.ok(!blockOf(fxRole.engine, rp1).containers.includes(roleMain));
  const expandedRole = fxRole.engine.expandSelection(fxRole.engine.pickAtPoint(50, 15), +1);
  assert.strictEqual(expandedRole.element, rcard);
  assert.deepStrictEqual(expandedRole.blocks, [rp1, rp2]);
});

test('TD 内多段落：TD 不在容器链，TR/TABLE 可逐级升级', () => {
  const pa = el('p', { id: 'pa' }, ['First para'], rect(0, 0, 200, 20));
  const pb = el('p', { id: 'pb' }, ['Second para'], rect(0, 24, 200, 20));
  const pc = el('p', { id: 'pc' }, ['Third para'], rect(0, 60, 200, 20));
  const cell = el('td', { id: 'cell' }, [pa, pb], rect(0, 0, 200, 50));
  const row1 = el('tr', { id: 'row1' }, [cell], rect(0, 0, 200, 50));
  const cell2 = el('td', { id: 'cell2' }, [pc], rect(0, 60, 200, 30));
  const row2 = el('tr', { id: 'row2' }, [cell2], rect(0, 60, 200, 30));
  const table = el('table', { id: 'tbl' }, [row1, row2], rect(0, 0, 200, 100));
  const fx = makeEngine([table]);
  const { engine } = fx;
  const blocks = engine.collectBlocks(fx.body);
  assert.deepStrictEqual(elementsOf(blocks), [pa, pb, pc]);

  const chainA = blockOf(engine, pa).containers;
  assert.deepStrictEqual(chainA, [row1, table], 'TD 不在容器链；TR 与 TABLE 的块集不同逐级保留');
  assert.ok(!chainA.includes(cell));

  const selA = engine.pickAtPoint(50, 10);
  const lvl1 = engine.expandSelection(selA, +1);
  assert.strictEqual(lvl1.element, row1);
  assert.deepStrictEqual(lvl1.blocks, [pa, pb]);
  const lvl2 = engine.expandSelection(lvl1, +1);
  assert.strictEqual(lvl2.element, table);
  assert.deepStrictEqual(lvl2.blocks, [pa, pb, pc]);
  assert.strictEqual(lvl2.canExpand, false);
});

// ==================== 11. extractText 契约 / 非 body root / 性能索引 ====================

test('extractText 契约：占位符顺序、trim、非法入参、根排除、混排剥离', () => {
  const multi = el('p', { id: 'multi' }, [
    'Use ', el('code', { id: 'c1' }, ['foo']), ' and ', el('code', { id: 'c2' }, ['bar']), '.'
  ]);
  const trimP = el('p', { id: 'trim' }, ['   padded text   ']);
  const spaceP = el('p', { id: 'space' }, ['a  b']);
  const emptyP = el('p', { id: 'empty' }, ['   ']);
  const btn = el('button', { id: 'btn' }, ['Copy']);
  const roleTip = el('div', { id: 'tt', role: 'tooltip' }, [el('p', {}, ['Tip'])]);
  const classTip = el('div', { id: 'tipclass', class: 'x-tooltip' }, [el('p', {}, ['Tip2'])]);
  const ariaHidden = el('div', { id: 'ariahidden', 'aria-hidden': 'true' }, [el('p', {}, ['Hidden'])]);
  const srSpan = el('span', { id: 'sr', class: 'visually-hidden' }, [el('em', {}, ['Hidden 2'])]);
  const mixedContainer = el('div', { id: 'mixed-container', class: 'ai-translation' }, [
    el('p', {}, ['Inside text']),
    el('button', {}, ['Control']),
    el('span', { class: 'sr-only' }, ['Aux'])
  ]);
  // 用正常容器（不带扩展 UI 类名）验证混排剥离
  const container = el('div', { id: 'container' }, [
    el('p', { id: 'inside-p' }, ['Inside text']),
    el('button', {}, ['Control']),
    el('span', { class: 'sr-only' }, ['Aux'])
  ]);
  void mixedContainer;

  const fx = makeEngine([multi, trimP, spaceP, emptyP, btn, roleTip, classTip, ariaHidden, srSpan, container]);
  const { engine } = fx;
  engine.collectBlocks(fx.body);

  const multiRes = engine.extractText(multi);
  assert.strictEqual(multiRes.text, 'Use [[c0]] and [[c1]].');
  assert.deepStrictEqual(multiRes.codeFragments, ['foo', 'bar']);
  assert.ok(multiRes.naturalLetters >= 5);
  assert.strictEqual(multiRes.translatable, true);
  assert.deepStrictEqual(engine.extractText(multi, {}), multiRes, 'options 传 {} 等价');
  assert.deepStrictEqual(engine.extractText(multi, { unknown: true }), multiRes, 'options 未知键忽略');

  assert.strictEqual(engine.extractText(trimP).text, 'padded text');
  assert.strictEqual(engine.extractText(spaceP).text, 'a  b', '只 trim 不折叠内部空白');
  const emptyRes = engine.extractText(emptyP);
  assert.strictEqual(emptyRes.text, '');
  assert.strictEqual(emptyRes.translatable, false);

  const empty = { text: '', codeFragments: [], naturalLetters: 0, translatable: false };
  assert.deepStrictEqual(engine.extractText(null), empty);
  assert.deepStrictEqual(engine.extractText(undefined), empty);
  assert.deepStrictEqual(engine.extractText(123), empty);
  assert.deepStrictEqual(engine.extractText({}), empty);

  assert.strictEqual(engine.extractText(btn).text, '', 'button 根返回空');
  assert.strictEqual(engine.extractText(roleTip).text, '', 'role=tooltip 根返回空');
  assert.strictEqual(engine.extractText(classTip).text, '', 'tooltip 类名根返回空');
  assert.strictEqual(engine.extractText(ariaHidden).text, '', 'aria-hidden 根返回空');
  assert.strictEqual(engine.extractText(srSpan).text, '', 'sr-only 根返回空');

  const containerRes = engine.extractText(container);
  assert.strictEqual(containerRes.text, 'Inside text', '混排容器剥离 button 与 sr-only 文案');
  assert.strictEqual(containerRes.translatable, true);
});

test('非 body root：只收集 root 内块，容器链不越出 root，aria 引用仍全局解析', () => {
  const outBtn = el('button', { id: 'out-btn', 'aria-labelledby': 'roottip' }, ['Info'], rect(0, 0, 60, 20));
  const r1 = el('p', { id: 'r1' }, ['Root one'], rect(10, 10, 400, 20));
  const r2 = el('p', { id: 'r2' }, ['Root two'], rect(10, 40, 400, 20));
  const rootTip = el('span', { id: 'roottip' }, ['Root tip'], rect(10, 70, 200, 20));
  const root = el('div', { id: 'root' }, [r1, r2, rootTip], rect(0, 0, 600, 200));
  const outside = el('p', { id: 'outside' }, ['Outside paragraph'], rect(0, 250, 400, 20));
  const fx = makeEngine([outBtn, root, outside]);
  const { engine } = fx;

  const blocks = engine.collectBlocks(root);
  assert.deepStrictEqual(elementsOf(blocks), [r1, r2], 'aria 引用目标在 root 内仍被排除');
  assert.deepStrictEqual(blockOf(engine, r1).containers, [root], '容器链来自 root 子树，root 自身可作为最后一环');
  assert.ok(!blockOf(engine, r1).containers.includes(fx.body));

  assert.strictEqual(engine.pickAtPoint(50, 15).element, r1);
  assert.strictEqual(engine.pickAtPoint(50, 45).element, r2);
  assert.strictEqual(engine.pickAtPoint(100, 260), null, 'root 外元素命中返回 null（不回退 body）');
  assert.strictEqual(engine.pickAtPoint(20, 80), null, 'root 内 aria 引用目标返回 null');
  assert.strictEqual(engine.extractText(rootTip).text, '');
});

test('pickAtPoint 热路径零样式/布局读取；expandSelection 容器测量至多一次 rectOf', () => {
  const s1 = el('p', { id: 's1' }, ['First block'], rect(0, 0, 200, 20));
  const s2 = el('p', { id: 's2' }, ['Second block'], rect(0, 40, 200, 20));
  const btn = el('button', { id: 'sbtn' }, ['Copy'], rect(0, 100, 50, 20));
  const pre = el('pre', { id: 'spre' }, ['code'], rect(0, 130, 200, 20));
  const wrap = el('div', { id: 'wrap' }, [s1, s2, btn, pre], rect(0, 0, 200, 160));
  const fx = makeEngine([wrap], { bodyRect: rect(0, 0, 500, 500) });
  const { engine, state } = fx;
  engine.collectBlocks(fx.body);

  const selS1 = engine.pickAtPoint(50, 10);
  assert.strictEqual(selS1.element, s1);

  state.styleCalls = 0;
  state.rectCalls = 0;

  // 直接命中（几何 hitTest 不走引擎 styleOf 适配器）
  for (let i = 0; i < 25; i++) {
    assert.strictEqual(engine.pickAtPoint(50, 10).element, s1);
    assert.strictEqual(engine.pickAtPoint(50, 50).element, s2);
  }
  // 容差命中 / 空白
  assert.strictEqual(pickOverride(fx, fx.body, 50, 24).element, s1);
  assert.strictEqual(pickOverride(fx, fx.body, 50, 36).element, s2);
  for (let i = 0; i < 25; i++) {
    assert.strictEqual(pickOverride(fx, fx.body, 50, 24).element, s1);
    assert.strictEqual(pickOverride(fx, fx.body, 50, 36).element, s2);
    assert.strictEqual(pickOverride(fx, fx.body, 50, 30), null);
    assert.strictEqual(pickOverride(fx, fx.body, 400, 300), null);
  }
  // 禁区
  for (let i = 0; i < 10; i++) {
    assert.strictEqual(pickOverride(fx, btn, 50, 10), null);
    assert.strictEqual(pickOverride(fx, pre, 50, 10), null);
  }
  assert.strictEqual(state.styleCalls, 0, 'pickAtPoint 全程不得调用 styleOf');
  assert.strictEqual(state.rectCalls, 0, 'pickAtPoint 全程不得调用 rectOf');

  // expandSelection 到容器：至多一次 rectOf
  state.rectCalls = 0;
  const containerSel = engine.expandSelection(selS1, +1);
  assert.strictEqual(containerSel.kind, 'container');
  assert.strictEqual(containerSel.element, wrap);
  assert.ok(state.rectCalls <= 1, 'expandSelection 容器测量至多调用一次 rectOf');
  assert.strictEqual(state.rectCalls, 1);

  // 已在顶端再放大 / 缩回原子块：不再测量容器
  state.rectCalls = 0;
  const idempotent = engine.expandSelection(containerSel, +1);
  assert.strictEqual(idempotent.level, 1);
  const backToBlock = engine.expandSelection(containerSel, -1);
  assert.strictEqual(backToBlock.kind, 'block');
  assert.strictEqual(state.rectCalls, 0);
});

test('长文档索引：1000+ 块 1000 次坐标命中正确且非 O(N) 全表扫描', () => {
  const COUNT = 1100;
  const paragraphs = [];
  for (let i = 0; i < COUNT; i++) {
    paragraphs.push(el('p', { id: 'perf-' + i }, ['Paragraph number ' + i], rect(100, 100 + i * 40, 400, 20)));
  }
  const bodyRect = rect(0, 0, 2000, 100 + COUNT * 40 + 200);

  // O(log N) 的 hitTest 桩，避免测试桩自身拖慢命中基准
  let bodyRef = null;
  function perfHitTest(x, y) {
    if (!bodyRef || x < 100 || x > 500 || y < 100) return bodyRef;
    const idx = Math.floor((y - 100) / 40);
    if (idx < 0 || idx >= COUNT) return bodyRef;
    const top = 100 + idx * 40;
    if (y >= top && y <= top + 20) return paragraphs[idx];
    return bodyRef;
  }

  const env = makeEngine(paragraphs, { bodyRect, hitTest: perfHitTest });
  bodyRef = env.body;
  const { engine } = env;
  const block = engine.collectBlocks(env.body);
  assert.strictEqual(block.length, COUNT);

  let seed = 123456789;
  function nextRandom() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  }

  const started = Date.now();
  for (let q = 0; q < 400; q++) {
    const i = nextRandom() % COUNT;
    const sel = engine.pickAtPoint(200, 100 + i * 40 + 10);
    assert.ok(sel, 'direct hit should resolve');
    assert.strictEqual(sel.element, paragraphs[i]);
  }
  for (let q = 0; q < 300; q++) {
    const i = nextRandom() % (COUNT - 1);
    const sel = engine.pickAtPoint(200, 100 + i * 40 + 26);
    assert.ok(sel, '6px gap tolerance hit should resolve');
    assert.strictEqual(sel.element, paragraphs[i]);
  }
  for (let q = 0; q < 200; q++) {
    const i = nextRandom() % (COUNT - 1);
    assert.strictEqual(engine.pickAtPoint(200, 100 + i * 40 + 30), null, '10px gap exceeds tolerance');
  }
  for (let q = 0; q < 100; q++) {
    const i = nextRandom() % COUNT;
    assert.strictEqual(engine.pickAtPoint(600, 100 + i * 40 + 10), null, 'x outside horizontal range');
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500, `1000 次命中耗时 ${elapsed}ms，应 < 500ms（宽裕上限）`);
});

// ==================== 12. 预取键文本同源 + getBlocks 副本 + 重建/失效语义 ====================

test('collectBlocks 文本与 extractText 完全同源；getBlocks 返回副本；重建/失效语义', () => {
  const p1 = el('p', { id: 'p1' }, ['Read ', el('a', { href: '#d' }, ['docs']), ' now'], rect(10, 10, 400, 20));
  const p2 = el('p', { id: 'p2' }, ['Run ', el('code', { href: '#c' }, ['npm install']), ' to start'], rect(10, 40, 400, 20));
  const h1 = el('h1', { id: 'h1' }, ['Doc title'], rect(10, 70, 400, 24));
  const doc = el('div', { id: 'doc' }, [h1, p1, p2], rect(0, 0, 500, 120));
  const fx = makeEngine([doc]);
  const { engine } = fx;

  const blocks = engine.collectBlocks(fx.body);
  assert.strictEqual(blocks.length, 3);

  const snapshotBlocks = engine.getBlocks();
  for (const block of snapshotBlocks) {
    const extracted = engine.extractText(block.element);
    assert.strictEqual(block.text, extracted.text, '预取/点击共享同一把文本键');
    assert.deepStrictEqual(block.codeFragments, extracted.codeFragments);
    assert.strictEqual(block.naturalLetters, extracted.naturalLetters);
    assert.strictEqual(extracted.translatable, true);
  }

  // getBlocks 返回副本，不因外部修改影响内部
  const copy1 = engine.getBlocks();
  const copy2 = engine.getBlocks();
  assert.notStrictEqual(copy1, copy2);
  copy1.push({});
  copy1[0].text = 'MUTATED';
  copy1[0].codeFragments.push('x');
  const internal = engine.getBlocks();
  assert.strictEqual(internal.length, 3);
  assert.notStrictEqual(internal[0].text, 'MUTATED');
  assert.deepStrictEqual(internal[0].codeFragments, copy2[0].codeFragments);

  // 连续两次 collectBlocks：旧选区失效（即使 DOM 未变）
  const sel = engine.pickAtPoint(100, 15);
  assert.strictEqual(sel.element, p1);
  assert.strictEqual(engine.isSelectionValid(sel), true);
  engine.collectBlocks(fx.body);
  assert.strictEqual(engine.isSelectionValid(sel), false, '旧快照选区失效');
  assert.strictEqual(engine.expandSelection(sel, +1), null);
  const fresh = engine.pickAtPoint(100, 15);
  assert.strictEqual(fresh.element, p1);
  assert.strictEqual(engine.isSelectionValid(fresh), true);

  // 被翻译 / 脱离 DOM 的选区失效
  p1.attrs['data-ai-translated'] = 'true';
  assert.strictEqual(engine.isSelectionValid(fresh), false, '被标记已翻译的选区失效');
  assert.strictEqual(engine.expandSelection(fresh, +1), null);
  delete p1.attrs['data-ai-translated'];
  assert.strictEqual(engine.isSelectionValid(fresh), true);
  p1.isConnected = false;
  assert.strictEqual(engine.isSelectionValid(fresh), false, '脱离 DOM 的选区失效');
  p1.isConnected = true;

  // invalidate 清空快照，下一次 pickAtPoint 自动重建
  engine.invalidate();
  assert.deepStrictEqual(engine.getBlocks(), []);
  assert.strictEqual(engine.isSelectionValid(fresh), false);
  const afterInvalidate = engine.pickAtPoint(100, 15);
  assert.ok(afterInvalidate);
  assert.strictEqual(afterInvalidate.element, p1);
  assert.strictEqual(engine.getBlocks().length, 3);
  assert.strictEqual(engine.extractText(p2).text, 'Run [[c0]] to start');
});
