/**
 * 本地 AI 纯核模块测试 — 通过注入的 fake API 覆盖诊断降级分支、语言检测、超时
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { BuiltInAICore } = require('../builtin-ai-core.js');

// ==================== formatDiagnosticError：9 层降级分支 ====================

test('NotAllowedError → 用户交互授权建议', () => {
  const msg = BuiltInAICore.formatDiagnosticError(
    Object.assign(new Error('需要手势'), { name: 'NotAllowedError' }),
    'readily', 'en', 'zh'
  );
  assert.ok(msg.includes('【可能原因】需要用户交互授权'));
  assert.ok(msg.includes('点击页面任意位置'));
});

test('errMsg 含 user activation 关键词同样命中授权分支', () => {
  const msg = BuiltInAICore.formatDiagnosticError(
    new Error('The operation requires user activation.'),
    'available', 'en', 'zh'
  );
  assert.ok(msg.includes('需要用户交互授权'));
});

test('NotReadableError → 语言包损坏建议', () => {
  const msg = BuiltInAICore.formatDiagnosticError(
    Object.assign(new Error('模型文件损坏'), { name: 'NotReadableError' }),
    'unknown', 'en', 'zh'
  );
  assert.ok(msg.includes('模型文件正在下载或已损坏'));
  assert.ok(msg.includes('chrome://on-device-translation-internals/'));
});

test('diagnosis readily/available 但 create 失败 → 模型加载提示', () => {
  const msg = BuiltInAICore.formatDiagnosticError(
    new Error('unknown'),
    'readily', 'en', 'zh'
  );
  assert.ok(msg.includes('语言包显示已安装'));
  assert.ok(msg.includes('首次使用需 20-30 秒'));
});

test('diagnosis check_failed → flags 检查提示', () => {
  const msg = BuiltInAICore.formatDiagnosticError(
    new Error('unknown'),
    'check_failed', 'en', 'zh'
  );
  assert.ok(msg.includes('无法检查语言包状态'));
  assert.ok(msg.includes('chrome://flags/#translation-api'));
});

test('默认分支：技术诊断结构完整，含源/目标语言', () => {
  const msg = BuiltInAICore.formatDiagnosticError(new Error('boom'), 'unknown', 'fr', 'zh-CN');
  assert.ok(msg.includes('【技术诊断】'));
  assert.ok(msg.includes('API 状态 (availability): unknown'));
  assert.ok(msg.includes('源语言: fr → 目标语言: zh-CN'));
  assert.ok(msg.includes('错误类型: Error'));
  assert.ok(msg.includes('错误详情: boom'));
});

// ==================== withTimeout ====================

test('withTimeout：按时完成返回结果', async () => {
  const result = await BuiltInAICore.withTimeout(Promise.resolve('ok'), 100, '超时');
  assert.equal(result, 'ok');
});

test('withTimeout：超时后 reject 错误消息', async () => {
  await assert.rejects(
    BuiltInAICore.withTimeout(new Promise(() => {}), 10, '语言检测超时'),
    /语言检测超时/
  );
});

// ==================== detectSourceLanguage ====================

function fakeDetector(results) {
  return {
    create: async () => ({ detect: async () => results })
  };
}

test('无 LanguageDetector API → 回退 en（detected=false）', async () => {
  const r = await BuiltInAICore.detectSourceLanguage('hello', null);
  assert.deepEqual(r, { sourceLang: 'en', detected: false });
});

test('检测成功 → 返回结果数组第一项（与既有行为一致，不排序）', async () => {
  const r = await BuiltInAICore.detectSourceLanguage('bonjour', fakeDetector([
    { detectedLanguage: 'fr', confidence: 0.9 },
    { detectedLanguage: 'en', confidence: 0.4 }
  ]));
  assert.deepEqual(r, { sourceLang: 'fr', detected: true });
});

test('检测结果为空数组 → 回退 en', async () => {
  const r = await BuiltInAICore.detectSourceLanguage('x', fakeDetector([]));
  assert.deepEqual(r, { sourceLang: 'en', detected: false });
});

test('detect 抛错 → 回退 en 并携带 error 信息', async () => {
  const r = await BuiltInAICore.detectSourceLanguage('x', {
    create: async () => ({ detect: async () => { throw new Error('detector broken'); } })
  });
  assert.equal(r.sourceLang, 'en');
  assert.equal(r.detected, false);
  assert.equal(r.error, 'detector broken');
});

test('create 超时 → 回退 en 并携带超时错误', async () => {
  const r = await BuiltInAICore.detectSourceLanguage('x', {
    create: () => new Promise(() => {})
  }, { DETECTOR_CREATE: 10, DETECTOR_DETECT: 10 });
  assert.equal(r.sourceLang, 'en');
  assert.equal(r.error, '语言检测器初始化超时');
});
