/**
 * config.js 纯逻辑测试 — 模式降级与错误文案归一化
 *
 * 这两个规则直接决定用户看到什么：REMOTE 无 Key 时必须降级为本地；
 * 错误文案必须按「状态码 → 错误名/errno → 原始消息」三级降级。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const {
  getEffectiveMode,
  getFriendlyErrorMessage,
  detectProvider,
  mapToBuiltInAILanguage,
  DEFAULT_CONFIG,
  ERROR_MESSAGES,
} = require('../config.js');

// ==================== getEffectiveMode ====================

test('模式：LOCAL 直接生效', () => {
  assert.equal(getEffectiveMode({ translationMode: 'local', apiKey: 'sk-x' }), 'local');
});

test('模式：REMOTE 且有 Key 生效', () => {
  assert.equal(getEffectiveMode({ translationMode: 'remote', apiKey: 'sk-x' }), 'remote');
});

test('模式：REMOTE 无 Key 降级为 LOCAL', () => {
  assert.equal(getEffectiveMode({ translationMode: 'remote', apiKey: '' }), 'local');
});

test('模式：配置缺失时回落到默认模式', () => {
  const mode = getEffectiveMode({});
  assert.equal(typeof mode, 'string');
  assert.ok(['local', 'remote'].includes(mode));
});

test('模式：只有空白字符的 Key 视为未配置', () => {
  assert.equal(getEffectiveMode({ translationMode: 'remote', apiKey: '   ' }), 'local');
});

// ==================== getFriendlyErrorMessage ====================

test('错误文案：无错误对象时给出兜底文案', () => {
  assert.equal(getFriendlyErrorMessage(null), '未知错误');
  assert.equal(getFriendlyErrorMessage({}), '未知错误');
});

test('错误文案：结构化 status 优先于文案匹配', () => {
  const err = new Error('Incorrect API key provided');
  err.status = 401;
  assert.equal(getFriendlyErrorMessage(err), ERROR_MESSAGES['401']);
});

test('错误文案：403/404/429/5xx 都能按 status 归一', () => {
  [403, 404, 429, 500, 502, 503].forEach((status) => {
    const err = new Error('provider says something in english');
    err.status = status;
    const expected = ERROR_MESSAGES[String(status)];
    if (expected) assert.equal(getFriendlyErrorMessage(err), expected, `status ${status}`);
  });
});

test('错误文案：无 status 时按 HTTP 文案匹配（向后兼容）', () => {
  assert.equal(getFriendlyErrorMessage(new Error('HTTP 401: Unauthorized')), ERROR_MESSAGES['401']);
  assert.equal(getFriendlyErrorMessage(new Error('429: rate limited')), ERROR_MESSAGES['429']);
});

test('错误文案：URL 中的数字不应被误判为状态码', () => {
  const msg = 'failed to fetch https://api.example.com/401/models';
  assert.equal(getFriendlyErrorMessage(new Error(msg)), msg);
});

test('错误文案：abort 与常见 errno 有专门文案', () => {
  assert.equal(getFriendlyErrorMessage(new Error('The operation was aborted')), ERROR_MESSAGES['abort']);
  assert.equal(getFriendlyErrorMessage(new Error('getaddrinfo ENOTFOUND api.example.com')), ERROR_MESSAGES['ENOTFOUND']);
  assert.equal(getFriendlyErrorMessage(new Error('connect ETIMEDOUT')), ERROR_MESSAGES['ETIMEDOUT']);
  assert.equal(getFriendlyErrorMessage(new Error('connect ECONNREFUSED')), ERROR_MESSAGES['ECONNREFUSED']);
});

test('错误文案：无法识别时原样返回真实消息', () => {
  const msg = 'some provider specific failure';
  assert.equal(getFriendlyErrorMessage(new Error(msg)), msg);
});

// ==================== 其它纯函数 ====================

test('detectProvider 按 Base URL 识别供应商', () => {
  assert.equal(detectProvider('https://api.siliconflow.cn/v1'), 'siliconflow');
  assert.equal(detectProvider('https://api.anthropic.com/v1'), 'anthropic');
  assert.equal(detectProvider('https://api.deepseek.com/v1'), 'deepseek');
  assert.equal(detectProvider('https://api.openai.com/v1'), 'openai-compatible');
});

test('mapToBuiltInAILanguage 映射为 BCP 47 短码', () => {
  assert.equal(mapToBuiltInAILanguage('zh-CN'), 'zh');
  assert.equal(mapToBuiltInAILanguage('en'), 'en');
  assert.equal(mapToBuiltInAILanguage('unknown-code'), 'unknown');
});

test('DEFAULT_CONFIG 含历史上限与目标语言', () => {
  assert.ok(DEFAULT_CONFIG.historyLimit > 0);
  assert.ok(DEFAULT_CONFIG.targetLanguage);
});

test('错误文案：类型化错误（timeout / 浏览器网络失败）也有中文文案', () => {
  const timeout = new Error('请求超时（120000ms）');
  timeout.type = 'timeout';
  assert.equal(getFriendlyErrorMessage(timeout), ERROR_MESSAGES['abort']);

  const failedFetch = new Error('Failed to fetch');
  failedFetch.type = 'network';
  assert.equal(getFriendlyErrorMessage(failedFetch), ERROR_MESSAGES['ENOTFOUND']);
});
