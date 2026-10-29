/**
 * watermark.js（水印识别纯逻辑）用例
 *
 * 覆盖真实场景里踩过的两类水印：
 *   - 规格书：黑字画在 20% alpha 的透明组里，旋转 −45°，48pt（正文 11pt），文字 "Greatwall Power Supply"
 *   - 原理图：实心浅灰 #85878b，旋转 120°，49.7pt，文字 "Alibaba for RD team eyesonly"
 */

const test = require('node:test');
const assert = require('node:assert');

const WM = require('../watermark.js');

// pdf.js 的算子常量（与 vendored 6.1.200 一致）
const OPS = {
  save: 10, restore: 11, transform: 12, setGState: 9,
  beginText: 31, setTextMatrix: 34, moveText: 37, setLeadingMoveText: 38,
  setFont: 27, setFillRGBColor: 24, setFillGray: 25,
  showText: 44, showSpacedText: 45, nextLineShowText: 46, nextLineSetSpacingShowText: 47,
  paintFormXObjectBegin: 74, paintFormXObjectEnd: 75,
  beginGroup: 13, endGroup: 14, beginAnnotation: 76, endAnnotation: 77,
  beginSMask: 90, endSMask: 91, beginMask: 88, endMask: 89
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
  push(OPS.showText, [['g'], 2]);

  const res = WM.opWatermarkIndices(fn, args, OPS);
  assert.strictEqual(res.indices.length, 3, '只应命中组内那 3 段水印');
  const last = fn.findLastIndex(() => true);
  assert.ok(!res.indices.includes(fn.length - 2), '组后的正文 showText 不得被命中');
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
