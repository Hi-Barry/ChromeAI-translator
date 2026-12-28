/**
 * 本地注入候选页错误分类与候选循环（ticket #88）
 *
 * 事故背景：本地翻译逐个尝试候选标签页时，只放行「Cannot access contents」与
 * 「Frame with ID 0」两类注入错误，标签页关闭/无帧/空注入结果等候选级失败会直接
 * 抛出，剩余候选不再尝试；而内置 AI 不可用、语言对不支持等全局致命错误应当立即
 * 中止且不得误降级。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { BuiltInAIErrors } = require('../builtin-ai-errors.js');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// ==================== 错误分类：候选级 ====================

test('候选级错误：标签页关闭/不存在、无帧、拒绝注入、空注入结果都归类为 candidate', () => {
  const candidateMessages = [
    'Cannot access contents of url "chrome://extensions/". Extension manifest must request permission to access the respective host.',
    'Frame with ID 0 was removed.',
    'No frame with id 0 in tab 7.',
    'The frame was removed.',
    'No tab with id: 42.',
    'The tab was closed.',
    'Tab was closed.',
    'Tabs cannot be edited right now (user may be dragging a tab).',
    'Cannot access a chrome:// URL',
    'Cannot access a chrome-extension:// URL of different extension',
    'The extensions gallery cannot be scripted.',
    '注入脚本无返回值，可能页面不允许注入',
    '本地翻译注入未就绪，请重试',
    '翻译结果为空，请重试',
    '无法获取当前页面，请重试'
  ];
  for (const message of candidateMessages) {
    assert.equal(
      BuiltInAIErrors.classifyError(new Error(message)),
      'candidate',
      `应归类为 candidate：${message}`
    );
    assert.equal(BuiltInAIErrors.isCandidateError({ message }), true);
  }
  // 字符串输入同样支持，便于直接分类 lastError.message
  assert.equal(BuiltInAIErrors.classifyError('No tab with id: 7.'), 'candidate');
});

// ==================== 错误分类：全局致命 ====================

test('全局致命错误：内置 AI 不可用、语言包/语言对不支持、超时与未知错误都归类为 fatal', () => {
  const fatalMessages = [
    'Chrome 内置翻译 API 不可用。请确保：\n1) Chrome 版本 ≥ 131\n2) 已开启 chrome://flags/#translation-api\n3) 非无痕模式',
    '离线翻译语言包未安装（en → zh）。请在扩展设置页点击「安装语言包」下载。',
    '语言对 (en → zh) 暂不支持离线翻译',
    '当前目标语言暂不支持离线翻译',
    '离线翻译失败\n\n【技术诊断】\n  API 状态 (availability): unavailable',
    '翻译超时，请重试',
    '翻译执行超时（30秒）',
    '翻译器初始化超时（30秒）',
    '需要用户交互。请先点击页面任意位置，再选中文本进行翻译。',
    '一些未知的非候选级错误'
  ];
  for (const message of fatalMessages) {
    assert.equal(
      BuiltInAIErrors.classifyError(new Error(message)),
      'fatal',
      `应归类为 fatal：${message}`
    );
    assert.equal(BuiltInAIErrors.isCandidateError(new Error(message)), false);
  }
  assert.equal(BuiltInAIErrors.classifyError(null), 'fatal');
  assert.equal(BuiltInAIErrors.classifyError(undefined), 'fatal');
  assert.equal(BuiltInAIErrors.classifyError({}), 'fatal');
});

// ==================== 候选循环行为 ====================

test('runCandidates：候选级失败继续尝试后续候选并成功返回译文', async () => {
  const tried = [];
  const candidateErrors = [];
  const outcome = await BuiltInAIErrors.runCandidates(
    [11, 22, 33],
    async (tabId) => {
      tried.push(tabId);
      if (tabId === 11) throw new Error('The tab was closed.');
      if (tabId === 22) throw new Error('No tab with id: 22.');
      return 'translated-by-' + tabId;
    },
    {
      onCandidateError: (err, tabId) => candidateErrors.push([tabId, err.message])
    }
  );
  assert.deepEqual(tried, [11, 22, 33], '前两个候选失败后必须继续尝试第三个');
  assert.deepEqual(candidateErrors, [
    [11, 'The tab was closed.'],
    [22, 'No tab with id: 22.']
  ]);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.value, 'translated-by-33');
  assert.equal(outcome.candidate, 33);
});

test('runCandidates：全部候选均为候选级失败 → exhausted，并带出最后错误', async () => {
  const tried = [];
  const outcome = await BuiltInAIErrors.runCandidates([1, 2], async (tabId) => {
    tried.push(tabId);
    if (tabId === 1) throw new Error('Cannot access contents of url "chrome://extensions/".');
    throw new Error('No frame with id 0 in tab 2.');
  });
  assert.deepEqual(tried, [1, 2]);
  assert.equal(outcome.status, 'exhausted');
  assert.equal(outcome.error.message, 'No frame with id 0 in tab 2.');
});

test('runCandidates：致命错误立即中止，不再尝试后续候选', async () => {
  let calls = 0;
  const fatal = new Error('Chrome 内置翻译 API 不可用。请确保：1) Chrome 版本 ≥ 131');
  const outcome = await BuiltInAIErrors.runCandidates([1, 2, 3], async () => {
    calls++;
    throw fatal;
  });
  assert.equal(calls, 1, '致命错误不得继续尝试其他候选');
  assert.equal(outcome.status, 'fatal');
  assert.equal(outcome.error, fatal);
});

test('runCandidates：候选级失败后遇到致命错误同样立即中止', async () => {
  const tried = [];
  const outcome = await BuiltInAIErrors.runCandidates([1, 2, 3], async (tabId) => {
    tried.push(tabId);
    if (tabId === 1) throw new Error('Frame with ID 0 was removed.');
    throw new Error('语言对 (en → zh) 暂不支持离线翻译');
  });
  assert.deepEqual(tried, [1, 2]);
  assert.equal(outcome.status, 'fatal');
  assert.match(outcome.error.message, /暂不支持离线翻译/);
});

test('runCandidates：空候选列表 → exhausted 且 error 为 null', async () => {
  const outcome = await BuiltInAIErrors.runCandidates([], async () => 'never');
  assert.equal(outcome.status, 'exhausted');
  assert.equal(outcome.error, null);
});

// ==================== background.js 接线守卫 ====================

test('接线：background.js 加载分类模块，候选循环交给 runCandidates 并按 fatal 中止', () => {
  const bg = read('background.js');
  assert.match(bg, /importScripts\([\s\S]*?builtin-ai-errors\.js/,
    'service worker 必须加载本地注入错误分类模块');
  assert.match(bg, /BuiltInAIErrors\.runCandidates\(/,
    '候选页循环必须走可测的 runCandidates');
  assert.match(bg, /outcome\.status\s*===\s*'fatal'[\s\S]*?throw outcome\.error/,
    '致命错误必须立即抛出，不得落入远程降级');
  assert.match(bg, /outcome\.status\s*===\s*'ok'/,
    '成功结果直接返回');
});
