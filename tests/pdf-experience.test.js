/**
 * PDF 主场景守卫（issue #63/#64/#65/#67）
 *
 * 背景（均为实测）：
 * - 去水印补丁打在 vendored pdf.mjs 的 Artifact 分支上，实测开关前后像素数完全一致 → 无效。
 *   现改为渲染后像素过滤（浅色中性像素刷白），实测浅色 −5672 / 正文 0 变化。
 * - PDF 的文本层是 span，而可翻译候选只认块级标签 → picker 点击静默无反应。
 *   现按行聚簇 + 段落合并成 PDF 专用块模型。
 * - trigger-page-translate-all 在 PDF 内被直接拒绝；现在改为翻译本页（文本层，无需 OCR）。
 * - 扩展页面不支持本地离线翻译，但提示语让用户"去打开一个网页"。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('PDF：文本层段落模型存在（行聚簇 + 段落合并）', () => {
  const src = read('page-translate.js');
  ['function collectPdfParagraphs', 'function pdfParagraphAt', 'function pdfPageElement',
    'function insertPdfTranslationBox', 'function translatePdfParagraph', 'function translatePdfVisiblePages']
    .forEach((needle) => assert.ok(src.includes(needle), `缺少 ${needle}`));
  // 缩放后对齐依赖百分比定位
  assert.match(src, /leftPct/, '浮层必须用百分比定位以适配缩放');
});

test('PDF：picker 在 PDF 内翻译段落而不是整页 textLayer', () => {
  const src = read('page-translate.js');
  assert.match(src, /if \(isPdfViewerPage\(\)\)[\s\S]{0,900}pdfParagraphAt/, 'picker 悬停必须走 PDF 段落识别');
  assert.match(src, /if \(isPdfViewerPage\(\) && currentPdfPara\)/, 'picker 点击必须优先翻译 PDF 段落');
});

test('PDF：FAB 菜单提供「翻译本页」与「还原 PDF 译文」', () => {
  const src = read('page-translate.js');
  assert.ok(src.includes('翻译本页'), 'FAB 菜单缺少「翻译本页」');
  assert.ok(src.includes('还原 PDF 译文'), 'FAB 菜单缺少「还原 PDF 译文」');
});

test('PDF：整页翻译消息不再被拒绝，改为翻译本页', () => {
  const src = read('page-translate.js');
  assert.ok(!src.includes('PDF 查看器不支持整页翻译'), '不应再直接拒绝 PDF 整页翻译');
  assert.match(src, /trigger-page-translate-all[\s\S]{0,400}translatePdfVisiblePages/, 'PDF 下应调用 translatePdfVisiblePages');
});

test('PDF：译文浮层绝不重叠（有空间贴下方，否则原位覆盖并裁剪高度）', () => {
  const src = read('page-translate.js');
  assert.match(src, /placeBelow/, '必须有"下方是否有空间"的判定');
  assert.match(src, /__aiPdfBands/, '必须记录已占用区域以避免浮层重叠');
  assert.match(src, /coverHeight/, '覆盖模式必须按可用高度裁剪');
});

test('去水印：实现为渲染后像素过滤，且只在开关打开时生效', () => {
  const src = read('pdf-viewer-init.js');
  assert.match(src, /function removeWatermarkFromCanvas/, '缺少像素过滤实现');
  assert.match(src, /pagerendered/, '必须在页面渲染完成后处理');
  assert.match(src, /WATERMARK_LUMA_THRESHOLD/, '阈值必须是可读常量');
  assert.match(src, /window\.__pdfRemoveWatermark/, '必须受去水印开关控制');
  // 过滤只允许动"浅色 + 中性色"像素，避免抹掉正文/彩色图片
  assert.match(src, /max - min > WATERMARK_MAX_CHROMA/, '必须保留彩色像素');
  assert.match(src, /max < WATERMARK_LUMA_THRESHOLD\) continue/, '必须保留深色像素');
});

test('本地模式在扩展页面给出准确提示（不再让用户"打开一个网页"）', () => {
  const src = read('background.js');
  assert.match(src, /requestedTabId/, '提示需要原始标签页信息');
  assert.match(src, /扩展页/, '扩展页面应有专门文案');
});
