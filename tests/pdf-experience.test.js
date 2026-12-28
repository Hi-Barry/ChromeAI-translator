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

test('PDF：真实鼠标序列点段落时 mousedown 不得当成「点空白」退出选段模式', () => {
  const src = read('page-translate.js');
  const start = src.indexOf('function onPickerMouseDown');
  assert.ok(start > 0, '缺少 onPickerMouseDown');
  // 截到函数体结束：PDF 路径的段落只记在 currentPdfPara 上（currentPick 恒为 null），
  // mousedown 若只看 currentPick 就会先退出模式、移除 click 监听，真实鼠标永远点不出译文。
  const body = src.slice(start, src.indexOf('\n  }', start));
  assert.match(body, /currentPdfPara/, 'mousedown 的空白判定必须同时考虑 PDF 段落命中');
  assert.match(body, /currentPick/, 'HTML 路径的空白判定必须保留');
  assert.match(body, /exitPickerMode\(\)/, '点空白仍必须退出选段模式');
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
  assert.match(viewer, /baseViewport\s*=\s*page\.getViewport\(\{ scale: baseScale \}\)/,
    '必须先以 currentScale 构造基准视口');
  assert.match(viewer, /cssUnitsPerPdf/, '必须把 PDF 用户单位换算成页面 CSS 单位（96/72）');
  assert.match(viewer, /getViewport\(\{ scale: baseScale \* cssUnitsPerPdf \* factor \}\)/,
    '渲染视口必须同时乘 CSS 单位与 screenshot 倍率（否则内容缩在左上角、水印映射错位）');
  assert.match(viewer, /borderLeft/, '选区平移必须扣除 .page 边框');
  assert.match(viewer, /borderTop/, '选区平移必须扣除 .page 边框');
  assert.match(viewer, /transform: \[1, 0, 0, 1,/, '必须用 transform 只渲染选区（内存与矩形成正比）');
  assert.match(viewer, /HIRES_MAX_DIM/, '必须有长边上限，避免巨型图');
});

test('去水印：流水线晚于 documentloaded 安装时也补处理当前文档', () => {
  const src = read('pdf-viewer-init.js');
  const start = src.indexOf('function installWatermarkPipeline');
  const end = src.indexOf('function wmReport', start);
  const body = src.slice(start, end);
  assert.match(body, /async function processDocumentLoaded\(\)/,
    '文档处理必须收敛为可立即补跑的函数');
  assert.match(body, /app\.eventBus\.on\('documentloaded',\s*processDocumentLoaded\)/,
    '正常路径仍监听 documentloaded');
  assert.match(body, /if \(app\.pdfDocument\)\s*Promise\.resolve\(\)\.then\(processDocumentLoaded\)/,
    '安装时文档已加载必须立即补跑（否则本地小 PDF 永远不识别水印）');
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
  // 水印区域内只能刷浅色中性像素（洗白纯逻辑在 watermark.js 的 whitenRegions）
  const wm = read('watermark.js');
  assert.match(wm, /opts\.lightLuma\s*:\s*110/, '深色阈值默认必须为 110');
  assert.match(wm, /if \(mx < lightLuma\) continue/, '深色正文必须保留');
  assert.match(wm, /opts\.chromaMax\s*:\s*40/, '彩色阈值默认必须为 40');
  assert.match(wm, /if \(mx - mn > chromaLimit\) continue/, '彩色（商标/图片）必须保留');
  assert.match(src, /WM\.whitenRegions\(/, '遮罩层必须复用共享的区域洗白实现');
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

// ==================== vendored PDF.js 版本与升级守卫 ====================
// 升级 vendor/pdfjs 时必须同步：文档版本号、file: 白名单补丁、新模块路径。

test('PDF.js：vendor 实际版本与文档/README 标注一致', () => {
  const pdf = read('vendor/pdfjs/build/pdf.mjs');
  const m = pdf.match(/version = "(\d+\.\d+\.\d+)"/);
  assert.ok(m, '无法从 pdf.mjs 读出 PDF.js 版本号');
  const version = m[1];
  ['AGENTS.md', 'README.md', 'docs/README.zh-CN.md'].forEach((file) => {
    assert.ok(read(file).includes(version), `${file} 未同步 PDF.js 版本号 v${version}`);
  });
  // 旧版本号不得残留（升级只改一处漏改另一处是最常见的漂移）
  assert.equal(/v6\.1\.200/.test(read('AGENTS.md')), false, 'AGENTS.md 残留旧 PDF.js 版本号');
});

test('PDF.js：vendor 的 viewer.mjs 保留 file:// 放行补丁', () => {
  const src = read('vendor/pdfjs/web/viewer.mjs');
  // 上游按 origin 相等才放行，扩展页（chrome-extension://）打开 file: PDF 会被判跨源
  assert.match(src, /fileOrigin === "null"/, 'file: 的 origin 恒为 "null"，必须有专门放行分支');
  assert.match(src, /file\.startsWith\("file:"\)/, '必须按 file: 前缀放行');
});

test('PDF.js：6.5 起渲染拆到 pdf.renderer.mjs，必须 vendored 且显式配置路径', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'vendor/pdfjs/build/pdf.renderer.mjs')),
    '缺少 pdf.renderer.mjs（6.5+ 渲染模块）');
  const init = read('pdf-viewer-init.js');
  assert.match(init, /rendererSrc:/, '未显式设置 rendererSrc，viewer 会按 ../build/ 相对扩展根目录解析到不存在路径');
  assert.match(init, /iccUrl:/, '未显式设置 iccUrl，ICC 配色会去扩展根目录上级找 → 404');
});

test('PDF.js：pdf-viewer.html 用 vendored 绝对路径加载 build/web，且不再引 l10n 资源', () => {
  const html = read('pdf-viewer.html');
  assert.match(html, /vendor\/pdfjs\/build\/pdf\.mjs/, '必须加载 vendored pdf.mjs');
  assert.match(html, /vendor\/pdfjs\/web\/viewer\.mjs/, '必须加载 vendored viewer.mjs');
  assert.match(html, /vendor\/pdfjs\/web\/viewer\.css/, '必须加载 vendored viewer.css');
  assert.match(html, /pdf-polyfill\.js/, '旧版 Chrome 缺 Math.sumPrecise，必须先加载补丁');
  // l10n：只打包 zh-CN / zh-TW 两份 FTL，必须引 vendored 的 locale.json（引错路径 = 界面退回英文）
  assert.match(html, /type="application\/l10n" href="vendor\/pdfjs\/web\/locale\/locale\.json"/,
    'PDF 查看器必须引 vendored locale.json，否则界面拿不到中文串');
  // 上游 6.5 的 DOM：少了签名属性面板，viewer.mjs 会找不到节点
  assert.match(html, /id="signatureProperties"/, 'DOM 未跟随上游 6.5（缺签名属性面板节点）');
});

test('PDF.js：worker/sandbox 仍走 polyfill 包装（不动上游文件本身）', () => {
  const workerWrapper = read('vendor/pdfjs/build/pdf.worker.polyfill.mjs');
  assert.match(workerWrapper, /Math\.sumPrecise/, 'worker 包装必须补 Math.sumPrecise');
  // 必须是动态 import：静态 import 会在包装层顶层代码之前求值，补丁晚于上游模块执行
  assert.match(workerWrapper, /import\('\.\/pdf\.worker\.mjs'\)/, '必须用动态 import 加载真正的 worker');
  assert.doesNotMatch(workerWrapper, /^import\s+['"]/m, '不得用顶层静态 import（会把补丁顶到上游模块之后）');
  const init = read('pdf-viewer-init.js');
  assert.match(init, /pdf\.worker\.polyfill\.mjs/, 'workerSrc 必须指向包装文件');
  assert.match(init, /pdf\.sandbox\.polyfill\.mjs/, 'sandboxBundleSrc 必须指向包装文件');
});

test('PDF.js：sandbox 包装必须透出 QuickJSSandbox 具名导出（否则表单脚本全废）', () => {
  const sandboxWrapper = read('vendor/pdfjs/build/pdf.sandbox.polyfill.mjs');
  // viewer.mjs 的用法：import(sandboxBundleSrc).then(m => m.QuickJSSandbox(wasmUrl))
  // 只做副作用导入（import './pdf.sandbox.mjs'）会让 m.QuickJSSandbox 为 undefined，
  // 实测报 "TypeError: pdfjsSandbox.QuickJSSandbox is not a function"（e2e 已覆盖）
  assert.match(sandboxWrapper, /export\s+(async\s+)?function\s+QuickJSSandbox/,
    '必须导出一个名为 QuickJSSandbox 的函数（viewer 直接调用它建沙箱）');
  assert.match(sandboxWrapper, /import\('\.\/pdf\.sandbox\.mjs'\)/, '必须用动态 import 加载上游 sandbox 模块');
  assert.match(sandboxWrapper, /Math\.sumPrecise/, 'sandbox 包装必须补 Math.sumPrecise');
  // 上游导出面（6.5.438）目前只有这一个名字，改了这里必须同步
  const upstream = read('vendor/pdfjs/build/pdf.sandbox.mjs');
  const exported = [...upstream.matchAll(/export\s*\{([^}]*)\}/g)].flatMap((m) => m[1].split(',')).map((t) => t.trim()).filter(Boolean);
  assert.deepEqual(exported, ['QuickJSSandbox'], `上游 sandbox 导出面变了：${exported.join(',')}`);
});

test('PDF.js：中文界面（只打包 zh-CN / zh-TW，且强制 zh-CN）', () => {
  const localeDir = path.join(ROOT, 'vendor/pdfjs/web/locale');
  assert.ok(fs.existsSync(path.join(localeDir, 'locale.json')), '缺 locale.json');
  ['zh-CN', 'zh-TW', 'en-US'].forEach((loc) => {
    const ftl = path.join(localeDir, loc, 'viewer.ftl');
    assert.ok(fs.existsSync(ftl), `缺 ${loc}/viewer.ftl`);
    assert.ok(fs.statSync(ftl).size > 10000, `${loc}/viewer.ftl 体积异常，可能没下载完整`);
  });
  // 只打中文：不许把上游 114 种语言一起塞进仓库（体积换不来价值）
  const locales = fs.readdirSync(localeDir).filter((n) => fs.statSync(path.join(localeDir, n)).isDirectory());
  assert.deepEqual(locales.sort(), ['en-US', 'zh-CN', 'zh-TW'],
    `locale 目录应只有中文两份 + en-US 兜底，实际：${locales.join(',')}`);
  // locale.json 必须能映射到我们打包的两个目录
  const map = JSON.parse(fs.readFileSync(path.join(localeDir, 'locale.json'), 'utf8'));
  assert.equal(map['zh-cn'], 'zh-CN/viewer.ftl');
  assert.equal(map['zh-tw'], 'zh-TW/viewer.ftl');
  // en-US 是上游兜底语言：少了它，非中文环境会拿到空串界面（实测 CI 复现）
  assert.equal(map['en-us'], 'en-US/viewer.ftl');
  // 强制中文，不跟随浏览器语言；注意 PDF.js 6.5 只认 localeProperties.lang（locale 是无效键）
  const init = read('pdf-viewer-init.js');
  assert.match(init, /localeProperties: \{ lang: 'zh-CN' \}/, 'AppOptions 未强制中文界面');
  assert.doesNotMatch(init, /^\s*locale: '/m, 'locale 不是 PDF.js 6.5 的界面语言开关，写了也是空转');
});

test('PDF.js：中文 FTL 关键串齐全（工具栏/侧边栏）', () => {
  const ftl = read('vendor/pdfjs/web/locale/zh-CN/viewer.ftl');
  ['pdfjs-previous-button', 'pdfjs-next-button', 'pdfjs-page-input',
    'pdfjs-zoom-out-button', 'pdfjs-print-button', 'pdfjs-download-button'].forEach((key) => {
    assert.ok(ftl.includes(key), `zh-CN/viewer.ftl 缺键：${key}`);
  });
  assert.match(ftl, /上一页|下一页/, '中文串缺失，可能拿到了英文兜底');
});
