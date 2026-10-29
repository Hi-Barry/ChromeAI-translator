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
  // 已占用区间从现有浮层实测得出（而非另存数组），缩放/手动关闭后自动一致
  assert.match(src, /function usedBands/, '必须记录已占用区域以避免浮层重叠');
  assert.match(src, /getBoundingClientRect\(\)[\s\S]{0,120}bands\.push/, '占用区间应量自真实浮层');
  assert.match(src, /coverHeight/, '覆盖模式必须按可用高度裁剪');
});

test('PDF：段落切分对字号敏感（标题不与正文合并，浮层按标题字号渲染）', () => {
  const src = read('page-translate.js');
  assert.match(src, /sameSize/, '字号差过大必须断段');
  assert.match(src, /\* 0\.15/, '阈值应为 15% 字号差');
  assert.match(src, /medianFs/, '必须识别页面中位字号');
  assert.match(src, /heading/, '段落需带 heading 标记');
  assert.match(src, /var fontSize = para\.heading[\s\S]{0,120}Math\.min\(26/, '标题浮层必须按标题字号渲染（上限 26px）');
  assert.match(src, /setProperty\('font-size', fontSize/, '浮层字号必须来自上面的推算结果');
  assert.match(src, /__aiPdfParaCache/, '段落模型需按渲染尺寸缓存（悬停高频调用）');
});

test('PDF：高分辨率截图走主世界桥（不再受当前画布分辨率限制）', () => {
  const page = read('image-translate.js');
  assert.match(page, /function capturePdfRegionHiRes/, '缺少高分辨率截图入口');
  assert.match(page, /data-ai-pdf-hires-req/, '请求必须通过 DOM 属性跨世界传递');
  assert.match(page, /ai-translator:pdf-hires-result/, '必须等待主世界回传');
  assert.match(page, /HIRES_TIMEOUT_MS/, '必须有超时兜底');
  assert.match(page, /capturePdfRegionHiRes\(rect\)[\s\S]{0,600}captureFromPdfCanvas/, '失败必须回退到旧裁剪路径');

  const viewer = read('pdf-viewer-init.js');
  assert.match(viewer, /function renderHiResRegion/, '主世界必须有重渲染实现');
  assert.match(viewer, /getViewport\(\{ scale: baseScale \* factor \}\)/, '必须按倍率构造视口');
  assert.match(viewer, /transform: \[1, 0, 0, 1,/, '必须用 transform 只渲染选区（内存与矩形成正比）');
  assert.match(viewer, /HIRES_MAX_DIM/, '必须有长边上限，避免巨型图');
});

test('去水印：结构识别 + 遮罩层，不改写页面 canvas', () => {
  const src = read('pdf-viewer-init.js');
  // 识别：文本特征 + 图层名（仅作证据，不改可见性）
  assert.match(src, /learnWatermarkStrings/, '必须用跨页重复度学习水印字符串');
  assert.match(src, /findWatermarkLayers/, '必须把命名像水印的图层当作证据');
  assert.doesNotMatch(src, /setVisibility\(/, '不得关图层（实测页眉就在那个图层里）');
  // 渲染：不得改写页面 canvas，只能在自己的遮罩层上做事
  assert.match(src, /function wmApplyOverlay/, '必须用遮罩层实现');
  assert.match(src, /canvas\.ai-wm-overlay/, '遮罩层必须是独立 canvas 节点');
  assert.match(src, /pointer-events', 'none'/, '遮罩层不能拦截交互');
  assert.doesNotMatch(src, /operationsFilter\s*[:,=]/, '不得再用算子过滤器（实测会弄丢页眉）');
  // 水印区域内只能刷浅色中性像素
  assert.match(src, /if \(mx < 110\) continue/, '深色正文必须保留');
  assert.match(src, /if \(mx - mn > 40\) continue/, '彩色（商标/图片）必须保留');
  // 文本层也要剔除，否则仍有幽灵选区方块 + 复制带水印字
  assert.match(src, /getTextContent/, '必须过滤文本层');
  assert.match(src, /window\.__pdfRemoveWatermark/, '必须受去水印开关控制');
  // 旧实现必须彻底消失
  assert.doesNotMatch(src, /WATERMARK_LUMA_THRESHOLD/, '不得回到整页亮度阈值刷白');
  assert.doesNotMatch(src, /canvas[^\n]*putImageData|putImageData[^\n]*canvas/, '不得对页面 canvas 写回（只允许写遮罩层）');
});

test('去水印：vendor 里不得有跳过 /Artifact 的补丁（页眉/页脚就是 Artifact）', () => {
  const pdf = read('vendor/pdfjs/build/pdf.mjs');
  assert.doesNotMatch(pdf, /__pdfRemoveWatermark/,
    '开关打开时跳过 /Artifact，会连页眉、页脚、页码一起弄丢（实测 CRPS 规格书整个页眉块都是 Artifact）');
  assert.match(pdf, /if \(tag === "OC"\)/, '只应按 OC 图层控制可见性');
});

test('去水印：vendored pdf.js 打了 operationsFilter 双参数补丁（对齐上游 #21868）', () => {
  const pdf = read('vendor/pdfjs/build/pdf.mjs');
  assert.match(pdf, /operationsFilter\(i, operatorList\)/,
    '过滤器必须能拿到算子列表，否则下标与 getOperatorList() 错位（上游 issue #20399）');
});

test('去水印：watermark.js 在 pdf-viewer.html 中先于 pdf-viewer-init.js 加载', () => {
  const html = read('pdf-viewer.html');
  const wm = html.indexOf('watermark.js');
  const init = html.indexOf('pdf-viewer-init.js');
  assert.ok(wm > 0, '必须加载 watermark.js');
  assert.ok(wm < init, 'watermark.js 必须先于 pdf-viewer-init.js 加载');
});

test('本地模式在扩展页面给出准确提示（不再让用户"打开一个网页"）', () => {
  const src = read('background.js');
  assert.match(src, /requestedTabId/, '提示需要原始标签页信息');
  assert.match(src, /扩展页/, '扩展页面应有专门文案');
});

test('PDF：双栏排版按栏判定满行并各自串链（否则每行都成一段）', () => {
  const src = read('page-translate.js');
  // 用页面中部空白沟分栏
  assert.match(src, /function detectPdfGutter/, '必须检测栏间空白沟');
  assert.match(src, /cover\[i\] <= freeMax/, '分栏判定要用相对阈值（页眉/表格会横穿整页）');
  // 按栏各自记住上一段，而不是全局"上一个段落"
  assert.match(src, /var chain = \{\}/, '必须按栏串链');
  assert.match(src, /chain\[line\.col\]/, '合并邻居必须是同一栏的上一段');
  assert.match(src, /line\.col === -1 \? pageRect\.width/, '全宽行（跨栏）用整页宽度作参照');
  // 浮层几何同样要分栏：另一栏的浮层不是障碍
  assert.match(src, /b\.right > boxLeft \+ 1 && b\.left < boxRight - 1/, '障碍物必须按水平相交过滤');
  assert.match(src, /other\.col === para\.col/, '下边界只看同栏段落');
});

test('PDF：密集表格单元不做原位覆盖，且如实告知跳过数量', () => {
  const src = read('page-translate.js');
  assert.match(src, /function isTranslatablePdfBlock/, '缺少可翻译性判定');
  assert.match(src, /bottom - p\.top\) < 16/, '一行高的表格单元应跳过');
  assert.match(src, /跳过 '/, '提示语必须如实报告跳过数量');
});

test('PDF：项目符号按组翻译（单条只有一行高，放不下译文）', () => {
  const src = read('page-translate.js');
  assert.match(src, /function groupPdfParagraphs/, '缺少列表分组');
  assert.match(src, /Math\.max\(0, out\.length - 10\)/, '分组需回溯查找同栏同缩进的上一条（双栏交错）');
});
