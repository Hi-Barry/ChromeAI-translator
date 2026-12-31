/**
 * PDF.js vendor 版本与升级守卫（架构红线）
 *
 * 原文件前半部分用源码正则断言 PDF 段落模型 / picker 分支 / 浮层几何 / 去水印实现细节。
 * 按规格 #99 Testing Decisions，这些业务行为契约已迁移到真实 Chrome e2e（scripts/e2e/smoke.mjs
 * 的 PDF 文本层翻译、单段骨架、悬停覆盖层、缩放重排、去水印用例）与纯逻辑行为测试
 * （tests/pdf-overlay-relayout.test.js 执行真实 PDF 几何函数、tests/watermark.test.js 覆盖水印
 * 识别/洗白纯逻辑、tests/picker-engine.test.js 覆盖 HTML 选区引擎）。本文件仅保留 PDF.js
 * vendor 版本一致性、file:// 放行补丁、打包模块与中文 locale 等架构红线守卫。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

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
