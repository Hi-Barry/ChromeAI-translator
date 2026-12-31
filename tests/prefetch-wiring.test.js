/**
 * 预取接线守卫（spec #72 / ticket #77 / spec #99）
 *
 * 规格 #99 Testing Decisions：不再用正则扫描业务源码断言私有函数名/调用字面量/
 * if 写法；源码级守卫仅保留架构红线（配置默认值、脚本加载顺序）。
 *
 * 原 options.html/options.js/content.js 的源码正则守卫已迁移：
 *  - 配置项默认值 / 预取开关 / 隐私与本地模式说明 / 本地模式置灰：scripts/e2e/smoke.mjs 设置页用例
 *  - 图标出现即预取、超长不预取、开关关闭不预取、失败静默、取消/新选中替换、点击命中零新增请求：
 *    scripts/e2e/smoke.mjs 4.2 预取用例
 *  - 用户请求优先通道与排队取消作废在途条目：behavior 单测 + e2e
 *  - page-translate 单块/PDF 段落接入全页共享限流器：下方真实函数注入依赖的行为测试
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const readManifest = () => JSON.parse(read('manifest.json'));

/** 截出 page-translate.js 顶层函数（含 async 前缀）并注入依赖编译成可调用函数（黑盒行为测试） */
function extractFunction(name) {
  const src = read('page-translate.js');
  const marker = 'function ' + name + '(';
  let start = src.indexOf(marker);
  assert.notStrictEqual(start, -1, `page-translate.js 缺少顶层函数 ${name}()`);
  if (src.slice(start - 6, start) === 'async ') start -= 6;
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${name}() 花括号不配平`);
}

function compile(name, deps) {
  const names = Object.keys(deps);
  return new Function(...names, 'return ' + extractFunction(name))(...names.map((n) => deps[n]));
}

test('config.js：prefetchTranslation 默认开启', () => {
  const { DEFAULT_CONFIG } = require('../config.js');
  assert.strictEqual(DEFAULT_CONFIG.prefetchTranslation, true);
});

test('page-translate.js：单块翻译经全页共享限流器并走用户优先通道（行为）', async () => {
  const limiterCalls = [];
  const inserted = [];
  const blockEl = { hasAttribute: () => false, setAttribute() {}, removeAttribute() {} };
  const single = compile('translateSingleBlock', {
    getExtractEngine: () => ({
      extractText: () => ({ text: 'Hello world', codeFragments: ['--flag'], translatable: true })
    }),
    blockCache: {
      getCache: () => undefined,
      withCache: (text, fetchFn) => fetchFn().then((res) => (res && res.value !== undefined ? res.value : res))
    },
    CodeFragments: { restore: (translation, fragments) => translation + '|' + fragments.join(',') },
    insertTranslation: (el, text) => inserted.push([el, text]),
    pageActualMode: '',
    pageGeneration: { epoch: () => 1, isCurrent: () => true },
    pickerPrefetchLimiter: {
      run: (fn, options) => { limiterCalls.push(options); return fn(); }
    },
    translateWithSplitting: async () => ({ translation: 'translated', mode: 'remote' })
  });
  await single(blockEl, {});
  assert.deepStrictEqual(limiterCalls, [{ user: true }],
    '用户真实请求必须经全页预算记账且走优先通道（否则批量 5 路 + 预取 2 路 = 7 路）');
  assert.strictEqual(inserted.length, 1);
  assert.strictEqual(inserted[0][1], 'translated|--flag', '代码占位符按提取结果还原');

  // 纯代码/不可翻译块不查缓存、不发请求
  const skipTouched = [];
  const skip = compile('translateSingleBlock', {
    getExtractEngine: () => ({
      extractText: () => ({ text: '[[c0]]', codeFragments: ['npx foo'], translatable: false })
    }),
    blockCache: {
      getCache: () => { skipTouched.push('getCache'); return undefined; },
      withCache: () => { skipTouched.push('withCache'); }
    }
  });
  await skip(blockEl, {});
  assert.deepStrictEqual(skipTouched, [], '不可翻译块（纯代码）必须静默跳过');
});

test('page-translate.js：PDF 单段翻译同样经全页共享限流器并走用户优先通道（行为）', async () => {
  const limiterCalls = [];
  const inserted = [];
  const pdf = compile('translatePdfParagraph', {
    MIN_TEXT_LENGTH: 2,
    findExistingPdfBox: () => null,
    pageGeneration: { epoch: () => 1, isCurrent: () => true },
    blockCache: {
      getCache: () => undefined,
      withCache: (text, fetchFn) => fetchFn().then((res) => (res && res.value !== undefined ? res.value : res))
    },
    createPdfPendingSkeleton: () => null,
    pickerPrefetchLimiter: {
      run: (fn, options) => { limiterCalls.push(options); return fn(); }
    },
    translateWithSplitting: async () => ({ translation: 'ok', mode: 'remote' }),
    insertPdfTranslationBox: (pageEl, para, translation) => { inserted.push(translation); return {}; },
    pageActualMode: ''
  });
  await pdf({}, { text: 'A paragraph long enough' }, null, {});
  assert.deepStrictEqual(limiterCalls, [{ user: true }]);
  assert.deepStrictEqual(inserted, ['ok']);
});

test('共享模块在 manifest 与 pdf-viewer.html 中先于 content.js 加载（架构红线）', () => {
  const files = readManifest().content_scripts.flatMap((entry) => entry.js);
  assert.ok(files.includes('prefetch-policy.js'), 'manifest 未声明 prefetch-policy.js');
  assert.ok(files.indexOf('prefetch-policy.js') < files.indexOf('content.js'),
    'prefetch-policy.js 必须在 content.js 之前加载');

  const html = read('pdf-viewer.html');
  const policyIdx = html.indexOf('src="prefetch-policy.js"');
  const contentIdx = html.indexOf('src="content.js"');
  assert.notStrictEqual(policyIdx, -1, 'pdf-viewer.html 未加载 prefetch-policy.js');
  assert.ok(policyIdx < contentIdx, 'pdf-viewer.html 中 prefetch-policy.js 必须先于 content.js');
});
