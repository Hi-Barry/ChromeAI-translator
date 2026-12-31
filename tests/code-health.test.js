/**
 * 代码健康度守卫测试（源码级）
 *
 * 守住 issue #25 / spec #53 / ticket #54 的结论：
 *  - toast 只有一份实现，两个调用方都用共享模块
 *  - manifest 不再重复声明 cache-context.js（也就不会每页跑两次）
 *  - pdf-viewer.html 的 init 脚本在 MessageUtils 之后加载
 *  - 用户选中文本不再进控制台
 *  - AGENTS.md 版本号与 manifest 一致
 *  - 新增共享模块在无 DOM 的 node 环境可加载
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const readManifest = () => JSON.parse(read('manifest.json'));

test('toast 只有一份实现：仅 toast.js 持有 #ai-translate-toast 元素', () => {
  const jsFiles = fs.readdirSync(ROOT).filter((f) => f.endsWith('.js'));
  const owners = jsFiles.filter((f) => {
    const src = read(f);
    // 只有真正的实现才会持有元素 id 并查询/赋值它（页面脚本里出现 id 选择器不算）
    return /ELEMENT_ID\s*=\s*'ai-translate-toast'/.test(src) ||
      /getElementById\('ai-translate-toast'\)/.test(src) ||
      /toast\.id\s*=\s*'ai-translate-toast'/.test(src);
  });
  assert.deepStrictEqual(owners, ['toast.js'], 'toast 元素只允许在 toast.js 中创建/查询');
  assert.ok(/toast\.id\s*=\s*ELEMENT_ID/.test(read('toast.js')), 'toast.js 应设置共享 toast 元素 id');

  for (const file of ['page-translate.js', 'image-translate.js']) {
    const src = read(file);
    assert.ok(!src.includes('function showToast'), `${file} 不应再自带 showToast 副本`);
    assert.ok(src.includes('Toast.show('), `${file} 应调用共享 Toast.show`);
  }
});

test('manifest：cache-context.js 只声明一次，且没有任何文件重复声明', () => {
  const entries = readManifest().content_scripts;
  const flat = entries.flatMap((e) => e.js);

  assert.strictEqual(flat.filter((f) => f === 'cache-context.js').length, 1,
    'cache-context.js 重复声明会导致每页执行两次');
  assert.strictEqual(new Set(flat).size, flat.length,
    '同一文件不应出现在多个 content_scripts 入口（会重复执行/重置状态）');
  assert.ok(flat.includes('toast.js'), 'toast.js 必须在 page/image 脚本前加载');
});

test('pdf-viewer.html：pdf-viewer-init.js 在 message-utils.js 之后加载', () => {
  const html = read('pdf-viewer.html');
  const utilsIdx = html.indexOf('src="message-utils.js"');
  const initIdx = html.indexOf('src="pdf-viewer-init.js"');
  assert.notStrictEqual(utilsIdx, -1, 'pdf-viewer.html 应加载 message-utils.js');
  assert.notStrictEqual(initIdx, -1, 'pdf-viewer.html 应加载 pdf-viewer-init.js');
  assert.ok(initIdx > utilsIdx, 'pdf-viewer-init.js 引用 MessageUtils，必须在共享模块之后加载');
});

/**
 * 取 pdf-viewer.html 里全部 <script src="..."> 的加载顺序（含 vendor 的 .mjs，顺序即 DOM 顺序）。
 * pdf-viewer.html 是同一隔离世界的第二个入口：它不用 manifest 的 content_scripts，
 * 而是自己列 <script>，所以脚本顺序必须与 manifest 的依赖顺序一致，否则
 * 「用到时还没定义」只会在 PDF 页里以 ReferenceError 出现（node --test 看不出来）。
 */
function pdfViewerScripts() {
  const html = read('pdf-viewer.html');
  return [...html.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => m[1]);
}

// spec #72 的三条流式/增量/预取决策落地后新增的共享模块（stream-channel / delta-buffer /
// prefetch-policy）。它们此前只有 manifest 顺序守卫，pdf-viewer.html 的顺序没有任何断言。
test('pdf-viewer.html：流式/增量/预取共享模块按 manifest 顺序加载，且都在消费方之前', () => {
  const manifestJs = readManifest().content_scripts[0].js;
  const scripts = pdfViewerScripts();

  // 依赖顺序的权威来源是 manifest.json 的 content_scripts：这里先自检基准本身，
  // 免得 manifest 改了顺序而守卫还在拿旧顺序比对（那样守卫会悄悄失去意义）。
  const ordered = ['message-utils.js', 'stream-channel.js', 'delta-buffer.js', 'prefetch-policy.js'];
  const manifestIndex = ordered.map((f) => manifestJs.indexOf(f));
  assert.ok(manifestIndex.every((i) => i >= 0),
    `manifest 的 content_scripts 缺少模块：${JSON.stringify(ordered.filter((f, i) => manifestIndex[i] < 0))}`);
  assert.deepStrictEqual(manifestIndex, [...manifestIndex].sort((a, b) => a - b),
    'manifest 应把共享模块按 message-utils → stream-channel → delta-buffer → prefetch-policy 声明');

  // pdf-viewer.html 必须与 manifest 同序：任一份插错位置（例如把 delta-buffer 提到
  // message-utils 之前、或挪到 page-translate 之后）都会在这里变红。
  const index = ordered.map((f) => scripts.indexOf(f));
  assert.ok(index.every((i) => i >= 0),
    `pdf-viewer.html 缺少 <script>：${JSON.stringify(ordered.filter((f, i) => index[i] < 0))}`);
  assert.deepStrictEqual(index, [...index].sort((a, b) => a - b),
    'pdf-viewer.html 的流式/增量/预取模块顺序必须与 manifest.json 一致');

  // 消费方（content/page-translate/image-translate 直接调用 StreamChannel/DeltaBuffer/
  // PrefetchPolicy 的全局）必须在这些模块之后加载，且 pdf-viewer-init 仍排在 message-utils 之后。
  const consumers = ['content.js', 'page-translate.js', 'image-translate.js'];
  for (const consumer of consumers) {
    const consumerIndex = scripts.indexOf(consumer);
    assert.ok(consumerIndex >= 0, `pdf-viewer.html 应加载 ${consumer}`);
    for (const dep of ['stream-channel.js', 'delta-buffer.js', 'prefetch-policy.js', 'message-utils.js']) {
      assert.ok(scripts.indexOf(dep) < consumerIndex,
        `${dep} 必须在 ${consumer} 之前加载（后者直接使用它的全局）`);
    }
  }
});

test('content.js 不再把用户选中文本写进控制台', () => {
  const src = read('content.js');
  assert.ok(!src.includes('Selected text:'), '用户选中文本绝不允许进页面控制台');
});

test('AGENTS.md 版本号与 manifest.json 一致', () => {
  const version = readManifest().version;
  // 只认文档头部（第一个 --- 分隔线之前）的「当前版本 vX.Y.Z」标注，
  // 正文里其它位置的版本文字不能替代它；捕获完整版本 token 后精确比较，
  // 避免 v1.11.0 被 v1.11.00 / v1.11.0-beta 之类的前缀或扩展命中。
  const agents = read('AGENTS.md');
  const header = agents.split(/\r?\n---\r?\n/)[0];
  assert.ok(header && header !== agents, 'AGENTS.md 应有头部与 --- 分隔线');
  const match = header.match(/当前版本\s+v([0-9]+\.[0-9]+\.[0-9]+)(?![0-9A-Za-z.-])/);
  assert.ok(match, `AGENTS.md 头部应标注当前版本 v${version}（以 manifest.json 为准）`);
  assert.strictEqual(match[1], version,
    `AGENTS.md 头部标注的当前版本应与 manifest.json 一致（manifest=${version}, 标注=${match[1]}）`);
});

test('toast.js 在无 DOM 的 node 环境可加载', () => {
  const { Toast } = require('../toast.js');
  assert.strictEqual(typeof Toast.show, 'function');
  assert.deepStrictEqual(Object.keys(Toast.TYPE_COLORS).sort(), ['error', 'info', 'warn']);
});

test('config.js 的 debugLog 默认关闭，模块可在 node 加载', () => {
  const config = require('../config.js');
  assert.strictEqual(typeof config.debugLog, 'function');
  assert.strictEqual(config.DEFAULT_CONFIG.debugLog, false);

  const printed = [];
  const originalLog = console.log;
  console.log = (...args) => printed.push(args);
  try {
    config.debugLog('debug-off-should-not-print');
    config.setDebugLogEnabled(true);
    config.debugLog('debug-on');
  } finally {
    console.log = originalLog;
    config.setDebugLogEnabled(false);
  }
  assert.deepStrictEqual(printed, [['debug-on']]);
});

test('content_scripts 只有一个入口，且按依赖顺序显式列出全部脚本', () => {
  const manifest = readManifest();
  assert.strictEqual(manifest.content_scripts.length, 1, '多个入口会造成跨入口顺序依赖与重复执行');
  const js = manifest.content_scripts[0].js;
  const order = ['config.js', 'text-split.js', 'translation-cache.js', 'cache-context.js',
    'request-generation.js', 'message-utils.js', 'stream-channel.js', 'delta-buffer.js',
    'prefetch-policy.js', 'code-fragments.js', 'toast.js', 'content.js', 'picker-engine.js',
    'page-translate.js', 'image-translate.js'];
  assert.deepStrictEqual(js, order, '脚本必须按依赖顺序声明');
  assert.strictEqual(new Set(js).size, js.length, '同一脚本不得声明两次');
});

test('picker-engine.js：manifest 与 pdf-viewer.html 各声明一次，位于 code-fragments 之后、page-translate 之前', () => {
  const manifestJs = readManifest().content_scripts[0].js;
  assert.strictEqual(manifestJs.filter((f) => f === 'picker-engine.js').length, 1,
    'picker-engine.js 只允许在唯一 content_scripts 入口声明一次');
  const mEngine = manifestJs.indexOf('picker-engine.js');
  const mCode = manifestJs.indexOf('code-fragments.js');
  const mPage = manifestJs.indexOf('page-translate.js');
  assert.ok(mCode >= 0 && mCode < mEngine, 'manifest 中 code-fragments.js 必须在 picker-engine.js 之前');
  assert.ok(mPage > mEngine, 'manifest 中 picker-engine.js 必须在 page-translate.js 之前');

  const scripts = pdfViewerScripts();
  assert.strictEqual(scripts.filter((f) => f === 'picker-engine.js').length, 1,
    'pdf-viewer.html 应加载且只加载一次 picker-engine.js');
  const vEngine = scripts.indexOf('picker-engine.js');
  const vCode = scripts.indexOf('code-fragments.js');
  const vPage = scripts.indexOf('page-translate.js');
  const vContent = scripts.indexOf('content.js');
  assert.ok(vCode >= 0 && vCode < vEngine, 'pdf-viewer.html 中 code-fragments.js 必须在 picker-engine.js 之前');
  assert.ok(vContent >= 0 && vContent < vEngine, 'pdf-viewer.html 中 content.js 必须在 picker-engine.js 之前');
  assert.ok(vPage > vEngine, 'pdf-viewer.html 中 picker-engine.js 必须在 page-translate.js 之前');

  const { PickerEngine } = require('../picker-engine.js');
  assert.strictEqual(typeof PickerEngine.createPickerEngine, 'function',
    'picker-engine.js 应能在无 DOM 的 Node 环境加载');
});
