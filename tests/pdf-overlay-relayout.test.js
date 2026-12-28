/**
 * PDF 文本层浮层：缩放重排与项目符号合并键去重（ticket #85）
 *
 * 接缝说明：page-translate.js 是经典脚本 IIFE，node 里不能 require（顶层碰 window/chrome）。
 * 沿用 tests/picker-prefetch.test.js 的做法，从源码截取真实顶层函数注入依赖后执行：
 *   - pdfTranslationKey / pdfParagraphRelative / pdfRelativeToParagraph
 *   - computePdfBoxLayout / pdfLayoutBand / applyPdfBoxLayout / relayoutPdfPage
 *   - groupPdfParagraphs / findExistingPdfBox / removeExistingSingleBoxesForGroup
 * 断言的是真实源码里的函数与几何结果，不是另写一份实现。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function extractFunction(name) {
  const src = read('page-translate.js');
  const marker = 'function ' + name + '(';
  const start = src.indexOf(marker);
  assert.notStrictEqual(start, -1, `page-translate.js 缺少顶层函数 ${name}()`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${name}() 花括号不配对`);
}

const HELPER_NAMES = [
  'pdfPageBox', 'themeAttr', 'pdfOverlayRecords', 'removePdfTranslationBox', 'createPdfBoxElement',
  'pdfTranslationKey', 'pdfParagraphRelative', 'pdfRelativeToParagraph',
  'computePdfBoxLayout', 'pdfLayoutBand', 'applyPdfBoxLayout', 'relayoutPdfPage',
  'findExistingPdfBox', 'removeExistingSingleBoxesForGroup', 'groupPdfParagraphs'
];

function buildPdfGeometry(collectPdfParagraphs, extraGlobals) {
  const collect = collectPdfParagraphs || function () { return []; };
  const body = HELPER_NAMES.map(extractFunction).join('\n');
  const extras = extraGlobals || {};
  const extraNames = Object.keys(extras);
  return new Function('PDF_TRANSLATION_CLASS', 'collectPdfParagraphs', ...extraNames,
    body + '\nreturn { ' + HELPER_NAMES.join(', ') + ' };')(
    'ai-pdf-translation', collect, ...extraNames.map((name) => extras[name]));
}

function rel(overrides) {
  return Object.assign({
    topPct: 10, bottomPct: 14, leftPct: 8, widthPct: 80,
    lineHPct: 1.5, fontSizePct: 1.5, col: 0, heading: false
  }, overrides || {});
}

function blockFromRel(helper, width, height, r) {
  const p = helper.pdfRelativeToParagraph(r, width, height);
  return { top: p.top, bottom: p.bottom, left: p.left, right: p.right, col: r.col };
}

function makePlainBox(key, memberKeys) {
  const box = {
    __aiPdfMemberKeys: memberKeys,
    getAttribute(name) { return name === 'data-key' ? key : null; },
    remove() {
      if (!box.__page) return;
      const index = box.__page.boxes.indexOf(box);
      if (index !== -1) box.__page.boxes.splice(index, 1);
    }
  };
  return box;
}

function makeFakePage() {
  return {
    boxes: [],
    querySelector(selector) {
      const match = /data-key="([^"]+)"/.exec(selector);
      if (!match) return null;
      return this.boxes.find((box) => box.getAttribute('data-key') === match[1]) || null;
    },
    querySelectorAll() {
      return this.boxes.slice();
    },
    add(key, memberKeys) {
      const box = makePlainBox(key, memberKeys);
      box.__page = this;
      this.boxes.push(box);
      return box;
    }
  };
}

function makeStyleBox(paragraphRel, text) {
  const styles = {};
  const attrs = {};
  return {
    __aiPdfRel: paragraphRel,
    __aiPdfText: text,
    attrs: attrs,
    styles: styles,
    style: {
      setProperty(name, value) { styles[name] = value; },
      removeProperty(name) { delete styles[name]; }
    },
    setAttribute(name, value) { attrs[name] = value; },
    getAttribute(name) { return attrs[name]; },
    removeAttribute(name) { delete attrs[name]; },
    classList: { contains(name) { return name === 'ai-pdf-translation'; } }
  };
}

function pxNumber(value) {
  assert.match(String(value), /^-?\d+(?:\.\d+)?px$/);
  return parseFloat(value);
}

// ==================== 几何：缩放后锚定原段落、不越界、不重叠 ====================

test('PDF 浮层：贴下方与覆盖模式在放大/缩小后都按相对度量重新锚定', () => {
  const helper = buildPdfGeometry();

  // 贴下方：下方空白足够
  const belowRel = rel({ topPct: 10, bottomPct: 14, leftPct: 8, widthPct: 80 });
  const belowText = '这是一段用于测试贴下方模式的 PDF 译文，长度需要足够长以产生明显的估算高度变化。';
  const belowBlocks1 = [belowRel, rel({ topPct: 30, bottomPct: 34, leftPct: 8, widthPct: 80 })]
    .map((r) => blockFromRel(helper, 600, 800, r));
  const below1 = helper.computePdfBoxLayout(600, 800, belowRel, belowText, [], belowBlocks1);
  assert.ok(below1 && below1.mode === 'below', '下方有空间时应选择贴下方模式');
  assert.ok(Math.abs(below1.topPx - (800 * 0.14 + 3)) <= 1, '贴下方应锚定在段落底部 +3px');
  assert.ok(below1.topPx + below1.maxHeightPx <= 800, '贴下方浮层不得越出页面底边');

  const belowBlocks2 = [belowRel, rel({ topPct: 30, bottomPct: 34, leftPct: 8, widthPct: 80 })]
    .map((r) => blockFromRel(helper, 900, 1200, r));
  const below2 = helper.computePdfBoxLayout(900, 1200, belowRel, belowText, [], belowBlocks2);
  assert.ok(below2 && below2.mode === 'below');
  assert.ok(Math.abs(below2.topPx - (1200 * 0.14 + 3)) <= 1, '缩放后仍锚定原段落底部');
  assert.ok(below2.topPx > below1.topPx * 1.4, '放大后 top 必须随页面尺寸变化，不能沿用旧 px');
  assert.ok(below2.maxHeightPx <= 1200 - below2.topPx, '放大后 max-height 不得越界');

  const belowBlocks3 = [belowRel, rel({ topPct: 30, bottomPct: 34, leftPct: 8, widthPct: 80 })]
    .map((r) => blockFromRel(helper, 450, 600, r));
  const below3 = helper.computePdfBoxLayout(450, 600, belowRel, belowText, [], belowBlocks3);
  assert.ok(below3 && below3.mode === 'below');
  assert.ok(Math.abs(below3.topPx - (600 * 0.14 + 3)) <= 1, '缩小后仍锚定原段落底部');
  assert.ok(below3.topPx < below1.topPx, '缩小后 top 必须随之缩小');

  // 原位覆盖：下方空间不足（下一段就在下面）
  const coverRel = rel({ topPct: 78, bottomPct: 82, leftPct: 8, widthPct: 80 });
  const coverBlocks1 = [coverRel, rel({ topPct: 83, bottomPct: 87, leftPct: 8, widthPct: 80 })]
    .map((r) => blockFromRel(helper, 600, 800, r));
  const cover1 = helper.computePdfBoxLayout(600, 800, coverRel, belowText, [], coverBlocks1);
  assert.ok(cover1 && cover1.mode === 'cover');
  assert.ok(cover1.topPx + cover1.heightPx <= 800, '覆盖模式不得越出页面底边');
  assert.ok(cover1.topPx + cover1.heightPx <= 800 * 0.83 + 1, '覆盖模式不得压住下一段');

  const coverBlocks2 = [coverRel, rel({ topPct: 83, bottomPct: 87, leftPct: 8, widthPct: 80 })]
    .map((r) => blockFromRel(helper, 900, 1200, r));
  const cover2 = helper.computePdfBoxLayout(900, 1200, coverRel, belowText, [], coverBlocks2);
  assert.ok(cover2 && cover2.mode === 'cover');
  assert.ok(Math.abs(cover2.topPx - 1200 * 0.78) <= 1, '覆盖模式缩放后仍锚定原段落顶部');
  assert.ok(cover2.topPx > cover1.topPx * 1.4, '覆盖模式 top 必须随缩放重算');
  assert.ok(cover2.heightPx > cover1.heightPx, '覆盖模式 height 必须随缩放重算');
  assert.ok(cover2.topPx + cover2.heightPx <= 1200 * 0.83 + 1, '放大后仍不得压住下一段');
  assert.ok(cover2.topPx + cover2.heightPx <= 1200, '放大后不得越出页面');

  // 左右边界：靠右段落不得越出页面右边界
  const edgeRel = rel({ topPct: 20, bottomPct: 24, leftPct: 80, widthPct: 19 });
  const edgeLayout = helper.computePdfBoxLayout(600, 800, edgeRel, belowText, [], [
    blockFromRel(helper, 600, 800, edgeRel)
  ]);
  assert.ok(edgeLayout, '边缘段落仍应有布局');
  assert.ok(edgeLayout.leftPct + edgeLayout.widthPct <= 100.001, '浮层不得越出页面右边界');
});

test('PDF 浮层：同栏多段在放大/缩小后互不重叠且全部在页面内', () => {
  const helper = buildPdfGeometry();
  const translations = [
    '第一段译文需要一定的长度来触发高度估算，确保覆盖模式会占据段落之间的空间。',
    '第二段译文同样需要一定的长度来触发高度估算，确保相邻段落不会互相压住。',
    '第三段译文也要保持相同长度，验证整页重排后每一段都还锚定在原段落位置。'
  ];
  const rels = [
    rel({ topPct: 10, bottomPct: 14, leftPct: 8, widthPct: 80 }),
    rel({ topPct: 16, bottomPct: 20, leftPct: 8, widthPct: 80 }),
    rel({ topPct: 22, bottomPct: 26, leftPct: 8, widthPct: 80 })
  ];
  const allBlocksRel = rels.map((r) => r).concat([
    rel({ topPct: 28, bottomPct: 32, leftPct: 8, widthPct: 80 })
  ]);

  function layoutAt(width, height) {
    const blocks = allBlocksRel.map((r) => blockFromRel(helper, width, height, r));
    const bands = [];
    const layouts = rels.map((r, i) => {
      const layout = helper.computePdfBoxLayout(width, height, r, translations[i], bands, blocks);
      assert.ok(layout, `第 ${i + 1} 段应能布局`);
      bands.push(helper.pdfLayoutBand(layout, width));
      return layout;
    });
    return { layouts, width, height };
  }

  function assertNoOverlap(result, label) {
    const { layouts, width, height } = result;
    layouts.forEach((layout, i) => {
      const top = layout.topPx;
      const bottom = layout.topPx + (layout.mode === 'cover' ? layout.heightPx : layout.maxHeightPx);
      assert.ok(top >= 0 && bottom <= height + 0.001, `${label}：第 ${i + 1} 段越出页面纵向边界`);
      const left = (layout.leftPct / 100) * width;
      const right = ((layout.leftPct + layout.widthPct) / 100) * width;
      assert.ok(left >= 0 && right <= width + 0.001, `${label}：第 ${i + 1} 段越出页面横向边界`);
    });
    for (let i = 0; i < layouts.length; i++) {
      for (let j = i + 1; j < layouts.length; j++) {
        const a = layouts[i];
        const b = layouts[j];
        const aBottom = a.topPx + (a.mode === 'cover' ? a.heightPx : a.maxHeightPx);
        const bTop = b.topPx;
        assert.ok(aBottom <= bTop + 0.001,
          `${label}：第 ${i + 1} 段与第 ${j + 1} 段重叠（${aBottom} > ${bTop}）`);
      }
    }
  }

  const base = layoutAt(600, 800);
  assertNoOverlap(base, '原始尺寸');
  const zoomIn = layoutAt(1200, 1600);
  assertNoOverlap(zoomIn, '放大 2x');
  const zoomOut = layoutAt(300, 400);
  assertNoOverlap(zoomOut, '缩小 0.5x');
  assert.ok(zoomIn.layouts[0].topPx > base.layouts[0].topPx);
  assert.ok(zoomOut.layouts[0].topPx < base.layouts[0].topPx);
});

test('PDF 浮层：重排直接基于保存的相对度量，缩放后覆盖与贴下方浮层都更新', () => {
  let blocks = [];
  const helper = buildPdfGeometry(function () { return blocks; });
  const pageEl = {
    rect: { width: 600, height: 800 },
    boxes: [],
    getBoundingClientRect() { return { left: 0, top: 0, width: this.rect.width, height: this.rect.height }; },
    querySelectorAll() { return this.boxes; }
  };
  const rels = [
    rel({ topPct: 10, bottomPct: 14, leftPct: 8, widthPct: 80 }),       // cover
    rel({ topPct: 16, bottomPct: 20, leftPct: 8, widthPct: 80 }),       // cover
    rel({ topPct: 50, bottomPct: 54, leftPct: 8, widthPct: 80 })        // below
  ];
  const allBlocksRel = rels.concat([
    rel({ topPct: 22, bottomPct: 26, leftPct: 8, widthPct: 80 }),
    rel({ topPct: 58, bottomPct: 62, leftPct: 8, widthPct: 80 })
  ]);
  const boxRels = [rels[0], rels[1], rels[2]];
  const boxTexts = [
    '覆盖模式第一段译文需要足够长度以填满段落之间的空间，不能留下重叠。',
    '覆盖模式第二段译文需要足够长度以填满段落之间的空间，不能留下重叠。',
    '短'
  ];
  pageEl.boxes = boxRels.map((r, i) => makeStyleBox(r, boxTexts[i]));

  function updateBlocks() {
    blocks = allBlocksRel.map((r) => blockFromRel(helper, pageEl.rect.width, pageEl.rect.height, r));
  }

  updateBlocks();
  helper.relayoutPdfPage(pageEl);
  const initial = pageEl.boxes.map((box) => ({
    mode: box.attrs['data-mode'],
    top: pxNumber(box.styles.top),
    height: box.styles.height ? pxNumber(box.styles.height) : null,
    maxHeight: box.styles['max-height'] ? pxNumber(box.styles['max-height']) : null
  }));
  assert.strictEqual(initial[0].mode, 'cover');
  assert.strictEqual(initial[2].mode, 'below');
  assert.ok(initial[0].top + initial[0].height <= initial[1].top + 0.001,
    '原始尺寸下相邻覆盖浮层不重叠');
  assert.ok(initial[2].top > initial[0].top, '贴下方浮层应在下方段落处');

  // 模拟放大：页面尺寸变化，文本层段落模型重建，重排应全部重算
  pageEl.rect = { width: 900, height: 1200 };
  updateBlocks();
  helper.relayoutPdfPage(pageEl);
  const zoomed = pageEl.boxes.map((box) => ({
    mode: box.attrs['data-mode'],
    top: pxNumber(box.styles.top),
    height: box.styles.height ? pxNumber(box.styles.height) : null,
    maxHeight: box.styles['max-height'] ? pxNumber(box.styles['max-height']) : null
  }));
  assert.strictEqual(zoomed[0].mode, 'cover');
  assert.strictEqual(zoomed[2].mode, 'below');
  assert.ok(zoomed[0].top > initial[0].top * 1.4, '重排后覆盖浮层 top 必须按新尺寸重算');
  assert.ok(zoomed[0].height > initial[0].height, '重排后覆盖浮层 height 必须按新尺寸重算');
  assert.ok(zoomed[0].top + zoomed[0].height <= zoomed[1].top + 0.001,
    '放大后相邻覆盖浮层不重叠');
  assert.ok(zoomed[2].top > initial[2].top, '重排后贴下方浮层 top 必须按新尺寸重算');
  assert.ok(zoomed[2].top + zoomed[2].maxHeight <= 1200 + 0.001,
    '放大后贴下方浮层不得越出页面');
});

test('PDF 浮层：绑定缩放/重渲染/容器尺寸监听并重排全部页面', () => {
  const src = read('page-translate.js');
  const bind = extractFunction('bindPdfRelayoutWatch');
  assert.match(bind, /window\.addEventListener\('resize',\s*schedulePdfRelayout\)/,
    '必须监听窗口 resize 以触发重排');
  assert.match(bind, /ResizeObserver/, '必须监听页面/容器尺寸变化（缩放）');
  assert.match(bind, /MutationObserver/, '必须监听 PDF 重渲染/文本层重建');
  assert.match(src, /'scalechanging'/, 'PDF.js 缩放事件必须触发重排');
  assert.match(src, /'pagerendered'/, '页面重渲染事件必须触发重排');
  assert.match(src, /'textlayerrendered'/, '文本层重渲染事件必须触发重排');
  const all = extractFunction('relayoutAllPdfBoxes');
  assert.match(all, /relayoutPdfPage\(/, '全量重排必须调用单页重排');
  const init = extractFunction('init');
  assert.match(init, /bindPdfRelayoutWatch\(\)/, 'PDF 查看器初始化时必须绑定重排监听');
});

// ==================== 键去重：单段与项目符号合并组 ====================

test('PDF 键：同一段坐标下单段与合并组键必须可区分', () => {
  const helper = buildPdfGeometry();
  const para = { topPct: 12.34, leftPct: 5.67 };
  const single = helper.pdfTranslationKey(para, 'single');
  const group = helper.pdfTranslationKey(para, 'group');
  assert.notStrictEqual(single, group, '单段键与合并组键不得相同');
  assert.strictEqual(single, helper.pdfTranslationKey(para), '单段默认键应稳定');
  assert.strictEqual(group, helper.pdfTranslationKey(para, 'group'));
});

test('PDF 合并组：记录全部成员的单段键，首条单段已存在时整组不被跳过且不留重复浮层', () => {
  const bulletParas = [
    { text: '• First bullet item with enough text', left: 10, top: 100, right: 300, bottom: 118,
      leftPct: 2, topPct: 10, bottomPct: 11.8, widthPct: 58, lineH: 18, fontSize: 14, heading: false, col: 0 },
    { text: '• Second bullet item with enough text', left: 10, top: 121, right: 310, bottom: 139,
      leftPct: 2, topPct: 12.1, bottomPct: 13.9, widthPct: 60, lineH: 18, fontSize: 14, heading: false, col: 0 },
    { text: '• Third bullet item with enough text', left: 10, top: 142, right: 305, bottom: 160,
      leftPct: 2, topPct: 14.2, bottomPct: 16, widthPct: 59, lineH: 18, fontSize: 14, heading: false, col: 0 }
  ];
  const helper = buildPdfGeometry(function () { return bulletParas; });
  const pageGeometry = { getBoundingClientRect() { return { width: 500, height: 1000 }; } };
  const grouped = helper.groupPdfParagraphs(pageGeometry);
  assert.strictEqual(grouped.length, 1, '相邻项目符号应合并为一组');
  assert.strictEqual(grouped[0].group, true);
  assert.strictEqual(grouped[0].count, 3);
  assert.strictEqual(grouped[0].memberKeys.length, 3, '合并组必须记录全部成员键');
  assert.deepStrictEqual(grouped[0].memberKeys,
    bulletParas.map((p) => helper.pdfTranslationKey(p, 'single')));
  assert.ok(grouped[0].text.includes('• First') && grouped[0].text.includes('• Third'));

  const groupKey = helper.pdfTranslationKey(grouped[0], 'group');
  assert.notStrictEqual(groupKey, grouped[0].memberKeys[0], '合并组键不得等于首条单段键');

  // 首条（以及组内另一条）已有单段浮层：整组不能被当成已存在而跳过
  const page = makeFakePage();
  page.add(grouped[0].memberKeys[0]);
  page.add(grouped[0].memberKeys[1]);
  assert.strictEqual(helper.findExistingPdfBox(page, grouped[0]), null,
    '已有单段浮层时整组必须仍可翻译（键冲突会让整组被跳过）');

  // 整组写入前清理组内单段浮层，再写入组浮层：无重复、无重叠
  helper.removeExistingSingleBoxesForGroup(page, grouped[0]);
  assert.strictEqual(page.boxes.length, 0, '组内已有单段浮层应全部移除');
  page.add(groupKey, grouped[0].memberKeys);
  assert.strictEqual(page.boxes.length, 1);
  assert.ok(helper.findExistingPdfBox(page, grouped[0]) !== null, '整组写入后应能查到组浮层');
  assert.ok(helper.findExistingPdfBox(page, bulletParas[0]) !== null,
    '单段查询应能识别已被合并组覆盖，避免再叠一层');
});

test('PDF 几何基准：扣除 .page 的透明边框（9px），避免浮层坐标叠加边框偏移', () => {
  const helper = buildPdfGeometry();
  const pageEl = {
    getBoundingClientRect() { return { left: 100, top: 50, width: 668, height: 818 }; },
    clientLeft: 9,
    clientTop: 9
  };
  const box = helper.pdfPageBox(pageEl);
  assert.strictEqual(box.left, 109, '内容盒左边界应加边框宽度');
  assert.strictEqual(box.top, 59, '内容盒上边界应加边框宽度');
  assert.strictEqual(box.width, 650, '内容盒宽度必须扣除左右边框');
  assert.strictEqual(box.height, 800, '内容盒高度必须扣除上下边框');
});

test('PDF 浮层：缩放/重渲染清空 .page 子节点后，按页记录重建浮层并保持锚定', () => {
  function fakeElement() {
    const attrs = {};
    const styles = {};
    const classes = new Set();
    const el = {
      className: '',
      textContent: '',
      attrs,
      styles,
      children: [],
      parentNode: null,
      style: {
        setProperty(name, value) { styles[name] = value; },
        removeProperty(name) { delete styles[name]; }
      },
      setAttribute(name, value) { attrs[name] = String(value); },
      getAttribute(name) { return name in attrs ? attrs[name] : null; },
      removeAttribute(name) { delete attrs[name]; },
      addEventListener() {},
      appendChild(child) {
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      remove() {
        if (!el.parentNode) return;
        const i = el.parentNode.children.indexOf(el);
        if (i >= 0) el.parentNode.children.splice(i, 1);
        el.parentNode = null;
      },
      classList: {
        toggle(name) { if (classes.has(name)) classes.delete(name); else classes.add(name); },
        contains(name) { return classes.has(name); }
      }
    };
    return el;
  }
  const fakeDocument = { createElement() { return fakeElement(); } };
  const helper = buildPdfGeometry(function () { return []; }, {
    document: fakeDocument,
    uiTheme: 'candy'
  });
  const pageEl = {
    set: new Map(),
    children: [],
    getBoundingClientRect() { return { left: 0, top: 0, width: 600, height: 800 }; },
    querySelector() { return null; },
    querySelectorAll() { return this.children; },
    appendChild(el) { this.children.push(el); return el; }
  };
  const relInfo = rel({ topPct: 10, bottomPct: 14, leftPct: 8, widthPct: 80 });
  const record = {
    key: 'single:10.00:8.00',
    rel: relInfo,
    text: '重建的译文',
    para: {},
    memberKeys: ['single:10.00:8.00'],
    box: null
  };
  pageEl.__aiPdfOverlayRecords = new Map([[record.key, record]]);
  // 模拟 PDF.js pageView.reset() 把 .page 下我们的浮层节点全部移除（DOM 为空，只剩内存记录）
  assert.strictEqual(pageEl.querySelectorAll('.ai-pdf-translation').length, 0);

  helper.relayoutPdfPage(pageEl);

  assert.strictEqual(pageEl.children.length, 1, 'DOM 清空后重排必须重建缺失浮层');
  const box = pageEl.children[0];
  assert.strictEqual(box.getAttribute('data-key'), record.key);
  assert.strictEqual(box.getAttribute('data-mode'), 'below');
  assert.strictEqual(box.styles.top, '115px', '重建后按当前页面尺寸重新锚定段落底边 +3px');
  assert.strictEqual(box.textContent, '重建的译文');
  assert.strictEqual(record.box, box, '记录应指向重建后的节点');
});

test('PDF 插入：按组/单段使用区分键并清理冲突单段浮层', () => {
  const insert = extractFunction('insertPdfTranslationBox');
  assert.match(insert, /pdfTranslationKey\(para, isGroup \? 'group' : 'single'\)/,
    '插入时必须使用区分键');
  assert.match(insert, /removeExistingSingleBoxesForGroup\(pageEl, para\)/,
    '整组插入必须移除组内已有单段浮层');
  assert.match(insert, /box\.__aiPdfRel = rel/, '浮层必须保存相对度量供缩放重排');
  const translate = extractFunction('translatePdfParagraph');
  assert.match(translate, /findExistingPdfBox\(pageEl, para\)/,
    '去重必须经 findExistingPdfBox（含合并组覆盖判断）');
});
