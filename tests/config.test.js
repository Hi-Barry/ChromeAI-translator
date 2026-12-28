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
  migrateModelConfig,
  findModelOption,
  DEFAULT_CONFIG,
  ERROR_MESSAGES,
  TEXT_MODEL_OPTIONS,
  IMAGE_MODEL_OPTIONS,
  LEGACY_MODEL_MAP,
  PROVIDER_BASE_URLS,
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

test('模式：配置缺失时回落到 local', () => {
  assert.strictEqual(getEffectiveMode({}), 'local');
  assert.strictEqual(getEffectiveMode(undefined), 'local');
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
    assert.strictEqual(typeof expected, 'string', `ERROR_MESSAGES 缺少 status ${status} 的期望文案`);
    assert.ok(expected.length > 0, `status ${status} 的期望文案不能为空`);
    assert.equal(getFriendlyErrorMessage(err), expected, `status ${status}`);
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

test('detectProvider 识别新增供应商（思考参数按厂商分支依赖它）', () => {
  assert.equal(detectProvider(PROVIDER_BASE_URLS.bigmodel), 'bigmodel');
  assert.equal(detectProvider(PROVIDER_BASE_URLS.moonshot), 'moonshot');
  assert.equal(detectProvider(PROVIDER_BASE_URLS.minimax), 'minimax');
  assert.equal(detectProvider(PROVIDER_BASE_URLS.stepfun), 'stepfun');
  assert.equal(detectProvider(PROVIDER_BASE_URLS.dashscope), 'dashscope');
  assert.equal(detectProvider(PROVIDER_BASE_URLS.volcengine), 'volcengine');
  assert.equal(detectProvider(PROVIDER_BASE_URLS.hunyuan), 'hunyuan');
  assert.equal(detectProvider(PROVIDER_BASE_URLS.openrouter), 'openrouter');
  assert.equal(detectProvider(PROVIDER_BASE_URLS.opencode), 'opencode');
  // 空值不抛错（老配置可能没这个字段）
  assert.equal(detectProvider(undefined), 'openai-compatible');
});

// ==================== 模型清单与迁移 ====================

test('模型清单：每个预设项都带 value/label/group，且 value 不重复', () => {
  [TEXT_MODEL_OPTIONS, IMAGE_MODEL_OPTIONS].forEach(function (list) {
    const seen = new Set();
    list.forEach(function (item) {
      assert.ok(item.value, '缺少 value');
      assert.ok(item.label, '缺少 label: ' + item.value);
      assert.ok(item.group, '缺少 group: ' + item.value);
      assert.equal(typeof item.baseUrl, 'string', '缺少 baseUrl: ' + item.value);
      assert.equal(seen.has(item.value), false, '重复 value: ' + item.value);
      seen.add(item.value);
    });
    // 自定义模型必须排在不同分组且无 baseUrl（地址由用户手填）
    const custom = list.find(function (o) { return o.value === 'custom'; });
    assert.ok(custom, '缺少自定义模型项');
    assert.equal(custom.baseUrl, '');
  });
});

test('模型清单：去掉的死模型不再出现（SiliconFlow 中转 / GPT-4o / kimi-k2.6）', () => {
  const all = TEXT_MODEL_OPTIONS.concat(IMAGE_MODEL_OPTIONS).map(function (o) { return o.value; });
  ['Qwen/Qwen3-VL-235B-A22B-Instruct', 'moonshotai/Kimi-K2.6', 'gpt-4o-mini', 'gpt-4o',
    'kimi-k2.6', 'qwen-vl-max', 'deepseek-chat', 'deepseek-reasoner'].forEach(function (dead) {
    assert.equal(all.includes(dead), false, '死模型仍在清单里: ' + dead);
  });
});

test('模型清单：默认文本/图片模型都在清单内，且地址一致', () => {
  const text = findModelOption(DEFAULT_CONFIG.model);
  const image = findModelOption(DEFAULT_CONFIG.imageModel);
  assert.ok(text, '默认文本模型不在清单中');
  assert.ok(image, '默认图片模型不在清单中');
  assert.equal(DEFAULT_CONFIG.model, 'deepseek-flash');
  assert.equal(DEFAULT_CONFIG.imageModel, 'deepseek-flash');
  assert.equal(text.baseUrl, DEFAULT_CONFIG.apiBaseUrl);
  assert.equal(image.baseUrl, DEFAULT_CONFIG.imageApiBaseUrl);
});

test('模型清单：翻译专用组存在（qwen-mt / 豆包翻译 / 混元翻译）', () => {
  const mt = TEXT_MODEL_OPTIONS.filter(function (o) { return o.group.indexOf('翻译专用') === 0; });
  assert.ok(mt.length >= 3, '翻译专用组条目过少');
  assert.ok(mt.some(function (o) { return o.value === 'qwen-mt-plus'; }));
  assert.ok(mt.some(function (o) { return o.value === 'doubao-seed-translation-250915'; }));
});

test('迁移：同供应商的旧模型名换成新模型 id', () => {
  const next = migrateModelConfig({
    model: 'deepseek-chat',
    customModel: '',
    apiBaseUrl: PROVIDER_BASE_URLS.deepseek,
    imageModel: 'kimi-k2.6',
    imageCustomModel: '',
    imageApiBaseUrl: PROVIDER_BASE_URLS.moonshot
  });
  assert.equal(next.model, 'deepseek-flash');
  assert.equal(next.imageModel, 'kimi-k3.1-pro');
  // 迁移不改 base URL（那是用户 key 的归属）
  assert.equal(next.apiBaseUrl, PROVIDER_BASE_URLS.deepseek);
  assert.equal(next.imageApiBaseUrl, PROVIDER_BASE_URLS.moonshot);
});

test('迁移：OpenAI 模型退化为自定义，原模型名保留', () => {
  const next = migrateModelConfig({
    model: 'gpt-4o-mini',
    customModel: '',
    apiBaseUrl: 'https://api.openai.com/v1',
    imageModel: 'gpt-4o',
    imageCustomModel: '',
    imageApiBaseUrl: 'https://api.openai.com/v1'
  });
  assert.equal(next.model, 'custom');
  assert.equal(next.customModel, 'gpt-4o-mini');
  assert.equal(next.imageModel, 'custom');
  assert.equal(next.imageCustomModel, 'gpt-4o');
  assert.equal(next.apiBaseUrl, 'https://api.openai.com/v1');
});

test('迁移：供应商对不上时不擅自换模型（改用自定义保留原名）', () => {
  const next = migrateModelConfig({
    model: 'deepseek-chat',
    customModel: '',
    apiBaseUrl: 'https://my-proxy.example.com/v1',
    imageModel: '',
    imageCustomModel: '',
    imageApiBaseUrl: ''
  });
  assert.equal(next.model, 'custom');
  assert.equal(next.customModel, 'deepseek-chat');
});

test('迁移：当前清单内的模型不被改动', () => {
  const input = {
    model: 'qwen4-max',
    customModel: '',
    apiBaseUrl: PROVIDER_BASE_URLS.dashscope,
    imageModel: 'deepseek-flash',
    imageCustomModel: '',
    imageApiBaseUrl: PROVIDER_BASE_URLS.deepseek
  };
  const next = migrateModelConfig(input);
  assert.equal(next.model, 'qwen4-max');
  assert.equal(next.imageModel, 'deepseek-flash');
  assert.equal(next.customModel, '');
});

test('迁移：LEGACY_MODEL_MAP 的每个目标都是清单内的值或 custom', () => {
  Object.keys(LEGACY_MODEL_MAP).forEach(function (from) {
    const to = LEGACY_MODEL_MAP[from];
    if (to === 'custom') return;
    assert.ok(findModelOption(to), from + ' 迁移目标不在清单里: ' + to);
  });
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
