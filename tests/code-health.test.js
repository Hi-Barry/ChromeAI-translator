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

test('content.js 不再把用户选中文本写进控制台', () => {
  const src = read('content.js');
  assert.ok(!src.includes('Selected text:'), '用户选中文本绝不允许进页面控制台');
});

test('AGENTS.md 版本号与 manifest.json 一致', () => {
  const version = readManifest().version;
  assert.ok(read('AGENTS.md').includes(`v${version}`),
    `AGENTS.md 应标注当前版本 v${version}（以 manifest.json 为准）`);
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
    'prefetch-policy.js', 'code-fragments.js', 'toast.js', 'content.js', 'page-translate.js',
    'image-translate.js'];
  assert.deepStrictEqual(js, order, '脚本必须按依赖顺序声明');
  assert.strictEqual(new Set(js).size, js.length, '同一脚本不得声明两次');
});
