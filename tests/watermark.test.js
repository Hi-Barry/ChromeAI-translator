/**
 * watermark.js（水印识别纯逻辑）用例
 *
 * 覆盖真实场景里踩过的两类水印：
 *   - 规格书：黑字画在 20% alpha 的透明组里，旋转 −45°，48pt（正文 11pt），文字 "Greatwall Power Supply"
 *   - 原理图：实心浅灰 #85878b，旋转 120°，49.7pt，文字 "Alibaba for RD team eyesonly"
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const WM = require('../watermark.js');
const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// pdf.js 的算子常量（必须与 vendored vendor/pdfjs/build/pdf.mjs 的 OPS 完全一致；
// 下面的守卫用例会直接读取 vendored 源码比对，任何漂移都会变红）
const OPS = {
  dependency: 1,
  setLineWidth: 2, setLineCap: 3, setLineJoin: 4, setMiterLimit: 5, setDash: 6,
  setRenderingIntent: 7, setFlatness: 8, setGState: 9,
  save: 10, restore: 11, transform: 12,
  moveTo: 13, lineTo: 14, curveTo: 15, curveTo2: 16, curveTo3: 17,
  closePath: 18, rectangle: 19, stroke: 20, closeStroke: 21, fill: 22, eoFill: 23,
  fillStroke: 24, eoFillStroke: 25, closeFillStroke: 26, closeEOFillStroke: 27,
  endPath: 28, clip: 29, eoClip: 30,
  beginText: 31, endText: 32,
  setCharSpacing: 33, setWordSpacing: 34, setHScale: 35, setLeading: 36,
  setFont: 37, setTextRenderingMode: 38, setTextRise: 39,
  moveText: 40, setLeadingMoveText: 41, setTextMatrix: 42,
  nextLine: 43, showText: 44, showSpacedText: 45,
  nextLineShowText: 46, nextLineSetSpacingShowText: 47,
  setCharWidth: 48, setCharWidthAndBounds: 49,
  setStrokeColorSpace: 50, setFillColorSpace: 51,
  setStrokeColor: 52, setStrokeColorN: 53, setFillColor: 54, setFillColorN: 55,
  setStrokeGray: 56, setFillGray: 57,
  setStrokeRGBColor: 58, setFillRGBColor: 59,
  setStrokeCMYKColor: 60, setFillCMYKColor: 61,
  shadingFill: 62, beginInlineImage: 63, beginImageData: 64, endInlineImage: 65,
  paintXObject: 66, markPoint: 67, markPointProps: 68,
  beginMarkedContent: 69, beginMarkedContentProps: 70, endMarkedContent: 71,
  beginCompat: 72, endCompat: 73,
  paintFormXObjectBegin: 74, paintFormXObjectEnd: 75,
  beginGroup: 76, endGroup: 77,
  beginAnnotation: 80, endAnnotation: 81,
  paintImageMaskXObject: 83, paintImageMaskXObjectGroup: 84,
  paintImageXObject: 85, paintInlineImageXObject: 86, paintInlineImageXObjectGroup: 87,
  paintImageXObjectRepeat: 88, paintImageMaskXObjectRepeat: 89,
  paintSolidColorImageMask: 90, constructPath: 91,
  setStrokeTransparent: 92, setFillTransparent: 93, rawFillPath: 94
};

function textItem(str, sizePt, angleDeg) {
  const rad = angleDeg * Math.PI / 180;
  const c = Math.cos(rad) * sizePt;
  const s = Math.sin(rad) * sizePt;
  return { str, height: sizePt, width: sizePt * str.length * 0.5, transform: [c, s, -s, c, 0, 0] };
}

test('旋转偏离正交：0/90 度视为不正交偏离，斜角大字命中', () => {
  assert.strictEqual(WM.rotationOffAxis(0), 0);
  assert.strictEqual(WM.rotationOffAxis(90), 0);
  assert.strictEqual(WM.rotationOffAxis(180), 0);
  assert.strictEqual(WM.rotationOffAxis(45), 45);
  assert.strictEqual(WM.rotationOffAxis(-45), 45);
  assert.strictEqual(WM.rotationOffAxis(120), 30);   // 原理图水印
  assert.strictEqual(WM.rotationOffAxis(170), 10);   // 接近倒置的横排，不算斜角
  assert.strictEqual(WM.rotationOffAxis(NaN), 0);
});

test('文本特征判定：斜角 + 大字号才是水印，90 度竖排标签与正文不算', () => {
  const items = [
    textItem('CUSTOMER:', 11, 0),
    textItem('MODEL NO.:', 11, 0),
    textItem('1OF66', 5.2, 90),                  // 图框竖排标签
    textItem('VER 1.0', 25.5, 90),               // 图框竖排标题（大但正交）
    textItem('Greatwall Power Supply', 48, -45), // 水印
    textItem('----Confidencial----', 48, -45)    // 水印
  ];
  const res = WM.collectTextCandidates(items);
  assert.ok(Math.abs(res.median - 11) < 0.5, `正文中位字号应为 11，实际 ${res.median}`);
  assert.strictEqual(res.candidates.length, 2);
  assert.deepStrictEqual(res.candidates.map((c) => c.str).sort(),
    ['----Confidencial----', 'Greatwall Power Supply']);
});

test('跨页学习水印字符串：每页 1 次但跨页重复也算（原理图场景）', () => {
  const page = (str) => ({ items: [textItem('BODY TEXT LINE', 11, 0), textItem(str, 49.7, 120)] });
  const res = WM.learnWatermarkStrings([page('Alibaba for RD team eyesonly'), page('Alibaba for RD team eyesonly'), page('Alibaba for RD team eyesonly')]);
  assert.strictEqual(res.strings.size, 1);
  assert.ok(res.strings.has('Alibaba for RD team eyesonly'));
});

test('跨页学习水印字符串：单页重复 2 次也算（规格书场景）', () => {
  const res = WM.learnWatermarkStrings([{
    items: [
      textItem('BODY', 11, 0),
      textItem('Greatwall Power Supply', 48, -45),
      textItem('----Confidencial----', 48, -45),
      textItem('Greatwall Power Supply', 48, -45)
    ]
  }]);
  // 单页样本里 "----Confidencial----" 只出现 1 次（真实文档靠跨 59 页重复才学到）
  assert.ok(res.strings.has('Greatwall Power Supply'));
});

test('跨页学习：普通文档（无斜角大字）不会误判', () => {
  const res = WM.learnWatermarkStrings([
    { items: [textItem('Chapter 1', 18, 0), textItem('body text', 10, 0)] },
    { items: [textItem('Chapter 2', 18, 0), textItem('body text', 10, 0)] }
  ]);
  assert.strictEqual(res.strings.size, 0);
});

test('图层名匹配：Watermark / Confidential / 水印，普通图层不匹配', () => {
  assert.ok(WM.isWatermarkLayerName('Watermark'));
  assert.ok(WM.isWatermarkLayerName('CONFIDENTIAL'));
  assert.ok(WM.isWatermarkLayerName('内部资料'));
  assert.ok(WM.isWatermarkLayerName('Draft'));
  assert.ok(!WM.isWatermarkLayerName('Layer 1'));
  assert.ok(!WM.isWatermarkLayerName(''));
  assert.ok(!WM.isWatermarkLayerName(null));
});

test('OCG order 树遍历 + 找水印图层（getGroups 为空时也能从 order 拿到）', () => {
  const config = {
    order: [{ name: 'Layer 1', order: ['22442R', { name: 'Sub', order: ['99R'] }] }, '7R'],
    getGroup(id) {
      return { '22442R': { name: 'Watermark' }, '99R': { name: 'Annotations' }, '7R': { name: 'Background' } }[id] || null;
    }
  };
  assert.deepStrictEqual(WM.walkOcgOrder(config.order, []), ['22442R', '99R', '7R']);
  assert.deepStrictEqual(WM.findWatermarkLayers(config), [{ id: '22442R', name: 'Watermark' }]);
  assert.deepStrictEqual(WM.findWatermarkLayers(null), []);
});

test('填充亮度解析：#85878b = 135，黑 = 0，数组形式也支持', () => {
  // #85878b = (133+135+139)/3 ≈ 135.7
  assert.strictEqual(Math.round(WM.fillLuma('#85878b')), 136);
  assert.strictEqual(Math.round(WM.fillLuma('#000000')), 0);
  assert.strictEqual(Math.round(WM.fillLuma('#ffffff')), 255);
  assert.strictEqual(Math.round(WM.fillLuma([255, 0, 0])), 85);
  assert.strictEqual(WM.fillLuma('bogus'), -1);
});

test('setGState 里取 ca（透明组 alpha）', () => {
  assert.strictEqual(WM.alphaFromGState([[['CA', 0.2], ['ca', 0.2]]], 1), 0.2);
  assert.strictEqual(WM.alphaFromGState([[['BM', 'source-over'], ['CA', 1], ['ca', 1]]], 0.5), 1);
  assert.strictEqual(WM.alphaFromGState(null, 0.7), 0.7);
});

test('算子走查：规格书水印是 20% alpha 的斜角大字，正文不动', () => {
  // 结构：正文若干 showText（黑、11pt、0 度）→ q / ca=0.2 / 旋转 -45 的 3 段文字 / Q
  const fn = [], args = [];
  const push = (f, a) => { fn.push(f); args.push(a === undefined ? null : a); };
  push(OPS.setFont, ['g_d0_f1', 11]);
  push(OPS.setFillRGBColor, '#000000');
  for (let i = 0; i < 6; i++) {
    push(OPS.beginText, null);
    push(OPS.setTextMatrix, [11, 0, 0, 11, 100, 700 - i * 14]);
    push(OPS.showText, [['g'], 3]);
  }
  push(OPS.save, null);
  push(OPS.setGState, [[['CA', 0.2], ['ca', 0.2]]]);
  push(OPS.transform, [33.94, -33.94, 33.94, 33.94, 170, 666]);
  push(OPS.setFont, ['g_d0_f9', 48]);
  for (let i = 0; i < 3; i++) {
    push(OPS.beginText, null);
    push(OPS.showText, [['g'], 5]);
  }
  push(OPS.restore, null);

  const res = WM.opWatermarkIndices(fn, args, OPS);
  assert.strictEqual(res.indices.length, 3, '应命中 3 个水印 showText');
  res.indices.forEach((i) => assert.strictEqual(fn[i], OPS.showText));
  // 正文（前 18 个算子里的 6 次 showText）不能被命中
  assert.ok(res.indices.every((i) => i > 18));
});

test('算子走查：原理图水印是实心浅灰斜角大字，90 度标签与正文不动', () => {
  const fn = [], args = [];
  const push = (f, a) => { fn.push(f); args.push(a === undefined ? null : a); };

  // 正文：黑、10pt、0 度
  push(OPS.setFont, ['f1', 10]);
  push(OPS.setFillRGBColor, '#2c2e35');
  for (let i = 0; i < 4; i++) {
    push(OPS.beginText, null);
    push(OPS.setTextMatrix, [10, 0, 0, 10, 50, 600 - i * 12]);
    push(OPS.showText, [['g'], 2]);
  }
  // 图框竖排标签：同样深色、25pt、旋转 90 度（正交，不能算斜角）
  push(OPS.beginText, null);
  push(OPS.setTextMatrix, [0, 25, -25, 0, 300, 500]);
  push(OPS.setFont, ['f1', 25]);
  push(OPS.showText, [['g'], 2]);
  // 水印：浅灰 #85878b、49.7pt、旋转 120 度，共 5 段
  push(OPS.setFillRGBColor, '#85878b');
  push(OPS.setFont, ['f2', 49.7]);
  for (let i = 0; i < 5; i++) {
    push(OPS.beginText, null);
    push(OPS.setTextMatrix, [0.5 * 49.7, -0.866 * 49.7, 0.866 * 49.7, 0.5 * 49.7, 100 + i, 400]);
    push(OPS.showText, [['g'], 3]);
  }

  const res = WM.opWatermarkIndices(fn, args, OPS);
  assert.strictEqual(res.indices.length, 5, '应命中 5 个水印 showText');
  const hits = res.indices.map((i) => args[i]);
  assert.ok(hits.length === 5);
  // 命中的都必须是水印那 5 段（在最后一次 setFillRGBColor '#85878b' 之后）
  const firstWatermark = fn.indexOf(OPS.setFillRGBColor, args.findIndex((a) => a === '#85878b'));
  assert.ok(res.indices.every((i) => i > firstWatermark - 2));
});

test('算子走查：命中数不足（单个斜排标题）不认水印，避免误杀', () => {
  const fn = [], args = [];
  const push = (f, a) => { fn.push(f); args.push(a === undefined ? null : a); };
  push(OPS.setFont, ['f1', 10]);
  push(OPS.setFillRGBColor, '#000000');
  push(OPS.beginText, null);
  push(OPS.setTextMatrix, [10, 0, 0, 10, 50, 600]);
  push(OPS.showText, [['g'], 2]);
  // 只有一个 45 度的大号标题
  push(OPS.setFillRGBColor, '#333333');
  push(OPS.setFont, ['f2', 40]);
  push(OPS.beginText, null);
  push(OPS.setTextMatrix, [28, 28, -28, 28, 100, 500]);
  push(OPS.showText, [['g'], 3]);

  const res = WM.opWatermarkIndices(fn, args, OPS);
  assert.deepStrictEqual(res.indices, []);
});

test('算子走查：form XObject 的矩阵会参与累计（旋转来自 XObject）', () => {
  const fn = [], args = [];
  const push = (f, a) => { fn.push(f); args.push(a === undefined ? null : a); };
  // 本文档约定：Tm 单位矩阵 + setFont 定字号（Word 导出常见）
  push(OPS.setFont, ['f1', 10]);
  push(OPS.setFillRGBColor, '#000000');
  for (let i = 0; i < 3; i++) {
    push(OPS.beginText, null);
    push(OPS.setTextMatrix, [1, 0, 0, 1, 50, 600 - i * 12]);
    push(OPS.showText, [['g'], 2]);
  }
  // 水印在旋转 45 度的 Form XObject 里，里面是浅色的普通横排大字
  push(OPS.setFillRGBColor, '#999999');
  push(OPS.paintFormXObjectBegin, [0.707, 0.707, -0.707, 0.707, 100, 100]);
  push(OPS.setFont, ['f2', 48]);
  for (let i = 0; i < 2; i++) {
    push(OPS.beginText, null);
    push(OPS.setTextMatrix, [1, 0, 0, 1, 0, 0]);
    push(OPS.showText, [['g'], 4]);
  }
  push(OPS.paintFormXObjectEnd, null);

  const res = WM.opWatermarkIndices(fn, args, OPS);
  assert.strictEqual(res.indices.length, 2, 'Form XObject 里的斜角大字应被识别');
});

test('算子走查：字号约定自适应（Tm 自带字号 vs Tf 定字号）', () => {
  // 约定 A：Tm 自带字号（CAD 原理图）
  const a = [], b = [];
  const pushA = (f, x) => { a.push(f); b.push(x === undefined ? null : x); };
  pushA(OPS.setFont, ['f1', 10]);
  pushA(OPS.setFillRGBColor, '#000000');
  for (let i = 0; i < 3; i++) {
    pushA(OPS.beginText, null);
    pushA(OPS.setTextMatrix, [10, 0, 0, 10, 50, 600 - i * 12]);
    pushA(OPS.showText, [['g'], 2]);
  }
  pushA(OPS.setFillRGBColor, '#85878b');
  pushA(OPS.setFont, ['f2', 49.7]);
  for (let i = 0; i < 3; i++) {
    pushA(OPS.beginText, null);
    pushA(OPS.setTextMatrix, [0.5 * 49.7, -0.866 * 49.7, 0.866 * 49.7, 0.5 * 49.7, 100, 400]);
    pushA(OPS.showText, [['g'], 3]);
  }
  assert.strictEqual(WM.opWatermarkIndices(a, b, OPS).indices.length, 3, 'Tm 自带字号的文档应识别');

  // 约定 B：Tm 单位矩阵 + Tf 定字号（Word 规格书）
  const c = [], d = [];
  const pushB = (f, x) => { c.push(f); d.push(x === undefined ? null : x); };
  pushB(OPS.setFont, ['f1', 11]);
  pushB(OPS.setFillRGBColor, '#000000');
  for (let i = 0; i < 3; i++) {
    pushB(OPS.beginText, null);
    pushB(OPS.setTextMatrix, [1, 0, 0, 1, 50, 600 - i * 12]);
    pushB(OPS.showText, [['g'], 2]);
  }
  pushB(OPS.setFont, ['f2', 48]);
  pushB(OPS.setGState, [[['CA', 0.2], ['ca', 0.2]]]);
  for (let i = 0; i < 3; i++) {
    pushB(OPS.beginText, null);
    pushB(OPS.setTextMatrix, [0.707, -0.707, 0.707, 0.707, 170, 666]);
    pushB(OPS.showText, [['g'], 4]);
  }
  assert.strictEqual(WM.opWatermarkIndices(c, d, OPS).indices.length, 3, 'Tf 定字号的文档应识别');
});

test('像素兜底安全校验：内容像素减少超过阈值即判不安全', () => {
  const before = { total: 100000, dark: 5000, chroma: 3000 };
  assert.ok(WM.isPixelDeltaSafe(before, { total: 100000, dark: 5000, chroma: 3000 }));
  assert.ok(WM.isPixelDeltaSafe(before, { total: 100000, dark: 4999, chroma: 2999 }));
  // 页眉被抹掉的真实数据比例（暗像素 -37.8%）必须被判定为不安全
  assert.ok(!WM.isPixelDeltaSafe(before, { total: 100000, dark: 3108, chroma: 851 }));
  assert.ok(!WM.isPixelDeltaSafe(null, before));
  assert.ok(!WM.isPixelDeltaSafe({ total: 0, dark: 0, chroma: 0 }, before));
});

test('countContentPixels：只统计暗像素与彩色像素', () => {
  const data = new Uint8ClampedArray([
    0, 0, 0, 255,        // 暗
    200, 200, 200, 255,  // 浅灰：不算暗
    200, 20, 20, 255,    // 彩色
    255, 255, 255, 255   // 白
  ]);
  const res = WM.countContentPixels(data);
  assert.deepStrictEqual(res, { total: 4, dark: 1, chroma: 1 });
});

test('算子走查：透明组（beginGroup/endGroup）内的水印不得污染组后正文', () => {
  const fn = [], args = [];
  const push = (f, a) => { fn.push(f); args.push(a === undefined ? null : a); };
  // 正文
  push(OPS.setFont, ['f1', 11]);
  push(OPS.setFillRGBColor, '#000000');
  push(OPS.beginText, null);
  push(OPS.setTextMatrix, [1, 0, 0, 1, 50, 600]);
  push(OPS.showText, [['g'], 2]);
  // 透明组（alpha 0.2）+ 旋转 45 度的水印
  push(OPS.beginGroup, null);
  push(OPS.setGState, [[['CA', 0.2], ['ca', 0.2]]]);
  push(OPS.transform, [33.94, -33.94, 33.94, 33.94, 170, 666]);
  push(OPS.setFont, ['f2', 48]);
  push(OPS.setFillRGBColor, '#000000');
  for (let i = 0; i < 3; i++) {
    push(OPS.beginText, null);
    push(OPS.showText, [['g'], 4]);
  }
  push(OPS.endGroup, null);
  // 组后正文（页眉）：必须仍然按“不透明白底黑字”判定，不能继承组内的 alpha/旋转
  push(OPS.beginText, null);
  push(OPS.setTextMatrix, [1, 0, 0, 1, 50, 700]);
  const postGroupShowTextIndex = fn.length;
  push(OPS.showText, [['g'], 2]);
  assert.strictEqual(fn[postGroupShowTextIndex], OPS.showText, '记录的必须是组后正文 showText 的真实下标');

  const res = WM.opWatermarkIndices(fn, args, OPS);
  assert.strictEqual(res.indices.length, 3, '只应命中组内那 3 段水印');
  assert.ok(!res.indices.includes(postGroupShowTextIndex), '组后的正文 showText 不得被命中');
});

test('跨页学习：水印被切成碎片时只保留最长键（不学 "a"/"r"/"e" 这种）', () => {
  const frag = (s, size) => ({ str: s, height: size, width: size, transform: [size * 0.5, -size * 0.866, size * 0.866, size * 0.5, 0, 0] });
  const page = () => ({
    items: [
      { str: 'BODY', height: 10, width: 20, transform: [10, 0, 0, 10, 0, 0] },
      frag('Alibaba for RD team', 49.7),
      frag('tea', 49.7),
      frag('a', 49.7),
      frag('r', 49.7),
      frag('eyesonly', 49.7)
    ]
  });
  const res = WM.learnWatermarkStrings([page(), page()]);
  assert.ok(res.strings.has('Alibaba for RD team'), '应保留完整水印串');
  assert.ok(res.strings.has('eyesonly'));
  assert.ok(!res.strings.has('a'), '短碎片必须丢弃');
  assert.ok(!res.strings.has('tea'), '被长键包含的碎片必须丢弃');
});

// ==================== 测试有效性加固（OPS 表漂移守卫与缺失键安全） ====================

test('OPS 守卫：tests 内置 OPS 表与 vendored pdf.mjs 的 OPS 完全一致', () => {
  const pdf = read('vendor/pdfjs/build/pdf.mjs');
  const m = pdf.match(/const OPS = \{([\s\S]*?)\n\};/);
  assert.ok(m, '未能从 vendored pdf.mjs 提取 OPS 表');
  const real = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^\s*([A-Za-z0-9_]+):\s*(\d+),?\s*$/);
    if (kv) real[kv[1]] = Number(kv[2]);
  }
  assert.ok(Object.keys(real).length >= 90, `解析到的 OPS 键数量异常：${Object.keys(real).length}`);
  assert.deepStrictEqual(OPS, real,
    'tests/watermark.test.js 的 OPS 表与 vendored pdf.mjs 漂移：必须同步真实算子编号并移除不存在的键');
  // 该 vendored 版本不存在 beginSMask/endSMask/beginMask/endMask，伪造键不得回来
  for (const fake of ['beginSMask', 'endSMask', 'beginMask', 'endMask']) {
    assert.strictEqual(OPS[fake], undefined, `不得保留 vendored 版本不存在的算子键 ${fake}`);
  }
});

test('算子走查：缺失 OPS 键时 undefined 算子不得造成栈泄漏/误匹配', () => {
  const fn = [], args = [];
  const push = (f, a) => { fn.push(f); args.push(a === undefined ? null : a); };
  // 仅提供核心算子，模拟调用方传入不完整 OPS 表（缺 beginSMask/beginMask 等键）
  const partial = {
    save: OPS.save, restore: OPS.restore, transform: OPS.transform,
    setGState: OPS.setGState, beginText: OPS.beginText, setTextMatrix: OPS.setTextMatrix,
    setFont: OPS.setFont, setFillRGBColor: OPS.setFillRGBColor, showText: OPS.showText
  };
  push(OPS.setFont, ['f1', 11]);
  push(OPS.setFillRGBColor, '#000000');
  for (let i = 0; i < 3; i++) {
    push(OPS.beginText, null);
    push(OPS.setTextMatrix, [1, 0, 0, 1, 50, 600 - i * 12]);
    push(OPS.showText, [['g'], 2]);
  }
  push(OPS.save, null);
  push(OPS.setGState, [[['CA', 0.2], ['ca', 0.2]]]);
  push(OPS.transform, [33.94, -33.94, 33.94, 33.94, 170, 666]);
  push(OPS.setFont, ['f2', 48]);
  for (let i = 0; i < 3; i++) {
    push(OPS.beginText, null);
    push(OPS.showText, [['g'], 4]);
  }
  // 畸形/未注册算子（undefined）：旧实现会把它当成缺失键 beginSMask 的隐式 save，
  // 导致随后的 restore 只弹出这份重复状态，水印旋转/alpha 泄漏到组后正文并误命中。
  push(undefined, null);
  push(OPS.restore, null);
  const postBodyIndex = fn.length;
  push(OPS.beginText, null);
  push(OPS.setTextMatrix, [1, 0, 0, 1, 50, 700]);
  push(OPS.showText, [['g'], 2]);

  const res = WM.opWatermarkIndices(fn, args, partial);
  assert.strictEqual(res.indices.length, 3, '只应命中 3 段水印');
  assert.ok(!res.indices.includes(postBodyIndex + 2), '组后正文不得因缺失 OPS 键误匹配');
});

// ==================== 选区区域坐标映射与像素洗白（纯逻辑） ====================

test('区域坐标映射：选区偏移、倍率、裁剪与边界', () => {
  // 选区 [80..150] × [30..90]（CSS 页面坐标），factor=2 → canvas 140×120
  const opts = {
    selectionLeft: 80,
    selectionTop: 30,
    scaleX: 2,
    scaleY: 2,
    canvasWidth: 140,
    canvasHeight: 120
  };
  const regions = [
    { x0: 100, y0: 50, x1: 140, y1: 70 },   // 完整落在选区内
    { x0: 60, y0: 10, x1: 100, y1: 50 },    // 与选区左上相交，需裁剪
    { x0: 0, y0: 0, x1: 30, y1: 30 },       // 完全在选区外（左上）→ 丢弃
    { x0: 140, y0: 70, x1: 170, y1: 100 },  // 与选区右下相交，需裁剪到画布边界
    { x0: 200, y0: 200, x1: 220, y1: 220 }  // 完全在选区外（右下）→ 丢弃
  ];
  assert.deepStrictEqual(WM.mapRegionsToCanvas(regions, opts), [
    { x0: 40, y0: 40, x1: 120, y1: 80 },
    { x0: 0, y0: 0, x1: 40, y1: 40 },
    { x0: 120, y0: 80, x1: 140, y1: 120 }
  ]);
  // 非等比缩放（页面 canvas 像素 / CSS 像素）也按各自倍率换算
  assert.deepStrictEqual(WM.mapRegionsToCanvas(
    [{ x0: 10, y0: 20, x1: 30, y1: 40 }],
    { selectionLeft: 0, selectionTop: 0, scaleX: 1.5, scaleY: 2.5, canvasWidth: 100, canvasHeight: 100 }
  ), [{ x0: 15, y0: 50, x1: 45, y1: 100 }]);
  // 非法/空输入安全返回空数组
  assert.deepStrictEqual(WM.mapRegionsToCanvas(null, { scaleX: 1, scaleY: 1, canvasWidth: 10, canvasHeight: 10 }), []);
});

test('像素洗白：只在水印区域内刷白浅色中性像素，区域外与深色/彩色保持原样', () => {
  const W = 8, H = 4;
  const data = new Uint8ClampedArray(W * H * 4);
  const setPx = (x, y, r, g, b) => {
    const i = (y * W + x) * 4;
    data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
  };
  // 全图铺成浅灰正文/表格线（200,200,200），模拟受影响的浅灰内容
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) setPx(x, y, 200, 200, 200);
  // 水印区域内：浅色中性（136,136,136）应刷白；深色正文与彩色保持
  setPx(1, 1, 136, 136, 136);   // in region, light neutral → white
  setPx(2, 1, 30, 30, 30);      // in region, dark → keep
  setPx(3, 1, 200, 40, 40);     // in region, colored → keep
  setPx(3, 0, 200, 40, 40);     // in region, colored
  // 区域外像素保持浅灰
  setPx(6, 3, 180, 180, 180);
  const before = Array.from(data);

  const regions = [{ x0: 1, y0: 1, x1: 4, y1: 2 }];
  const changed = WM.whitenRegions(data, W, H, regions);
  assert.strictEqual(changed, 1, '只应刷白水印区域内那 1 个浅色中性像素');
  assert.deepStrictEqual(Array.from(data.slice((1 * W + 1) * 4, (1 * W + 1) * 4 + 3)), [255, 255, 255]);
  // 区域内深色/彩色未变
  for (const [x, y] of [[2, 1], [3, 1]]) {
    const i = (y * W + x) * 4;
    assert.deepStrictEqual(Array.from(data.slice(i, i + 3)), Array.from(before.slice(i, i + 3)));
  }
  // 区域外浅灰未变
  const outside = (3 * W + 6) * 4;
  assert.deepStrictEqual(Array.from(data.slice(outside, outside + 3)), [180, 180, 180]);

  // 无水印区域：整幅图保持不变
  const emptyData = new Uint8ClampedArray(before);
  assert.strictEqual(WM.whitenRegions(emptyData, W, H, []), 0);
  assert.deepStrictEqual(Array.from(emptyData), before);
});

test('像素洗白：越界区域自动裁剪，不读写画布外像素', () => {
  const W = 3, H = 2;
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 150; data[i + 1] = 150; data[i + 2] = 150; data[i + 3] = 255;
  }
  const changed = WM.whitenRegions(data, W, H, [{ x0: -5, y0: -5, x1: 100, y1: 100 }]);
  assert.strictEqual(changed, W * H);
  for (let i = 0; i < data.length; i += 4) {
    assert.deepStrictEqual(Array.from(data.slice(i, i + 3)), [255, 255, 255]);
  }
});

// ==================== 页级统计去重（纯逻辑） ====================

test('遮罩统计：同一页重复应用不重复累计，按页替换像素值，多页统计准确', () => {
  const stats = WM.createMaskStats();
  stats.record(1, 100);
  assert.strictEqual(stats.pageCount(), 1);
  assert.strictEqual(stats.totalPixels(), 100);

  // 同一页重渲染再次应用：页数不变、像素按页替换而非累加
  stats.record(1, 100);
  assert.strictEqual(stats.pageCount(), 1);
  assert.strictEqual(stats.totalPixels(), 100);
  stats.record(1, 120);
  assert.strictEqual(stats.pageCount(), 1);
  assert.strictEqual(stats.totalPixels(), 120, '同一页重新应用应替换该页旧值而不是累加');

  // 第二页累加进总数
  stats.record(2, 50);
  assert.strictEqual(stats.pageCount(), 2);
  assert.strictEqual(stats.totalPixels(), 170);

  // 非正数/非法页号不污染统计
  stats.record(2, 0);
  stats.record(0, 30);
  stats.record('bad', 30);
  assert.strictEqual(stats.pageCount(), 2);
  assert.strictEqual(stats.totalPixels(), 170);
});

// ==================== pdf-viewer-init 接线守卫 ====================

test('pdf-viewer-init：高清 OCR 洗白必须区域裁剪，统计必须走页级去重器', () => {
  const src = read('pdf-viewer-init.js');
  const hiResStart = src.indexOf('async function renderHiResRegion');
  const hiResEnd = src.indexOf('document.addEventListener(HIRES_EVENT_IN', hiResStart);
  assert.ok(hiResStart > 0 && hiResEnd > hiResStart, '未找到 renderHiResRegion');
  const hiResBody = src.slice(hiResStart, hiResEnd);
  assert.match(hiResBody, /wmWatermarkRegionsCss/, '高清渲染必须复用文本层水印区域计算');
  assert.match(hiResBody, /mapRegionsToCanvas/, '必须把水印区域换算到选区×倍率坐标');
  assert.match(hiResBody, /whitenRegions/, '必须只在映射后的区域内刷白');
  assert.doesNotMatch(hiResBody, /for\s*\(\s*let\s+i\s*=\s*0;\s*i\s*<\s*px\.length/,
    '不得再对整个选区 canvas 全图扫描刷白');

  assert.doesNotMatch(src, /maskedPages\s*\+\+/, '不得再用标量累加页数');
  assert.doesNotMatch(src, /maskedPixels\s*\+=/, '不得再用标量累加像素');
  assert.match(src, /createMaskStats\(/, '必须用页级去重器统计唯一页数与像素');
  assert.match(src, /maskStats\.record\(/, '遮罩应用后必须按页记录');
  assert.match(src, /maskedPages:\s*wmState\.maskStats\.pageCount\(\)/, '__watermarkStats 必须返回唯一页数');
  assert.match(src, /maskedPixels:\s*wmState\.maskStats\.totalPixels\(\)/, '__watermarkStats 必须返回准确像素数');
  assert.match(src, /wmState\.maskStats\.pageCount\(\)\s*\+\s*' 页/, '提示文案必须使用唯一页数');
});
