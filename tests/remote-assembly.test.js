/**
 * 远程 LLM 请求组装模块测试 — URL/headers/prompt/模型选择/思考参数各分支
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RemoteAssembly } = require('../remote-assembly.js');
const { TRANSLATION_MODE, DEFAULT_CONFIG } = require('../config.js');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const baseConfig = {
  apiKey: 'sk-test',
  apiBaseUrl: 'https://api.example.com/v1',
  model: 'gpt-4o',
  customModel: '',
  targetLanguage: 'zh-CN',
  systemPrompt: DEFAULT_CONFIG.systemPrompt,
  disableThinking: false
};

// ==================== buildTextRequest：文本请求 ====================

test('文本请求：URL/headers/body 形状正确，模型直选', () => {
  const r = RemoteAssembly.buildTextRequest(baseConfig, 'Hello world');
  assert.equal(r.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(r.headers.Authorization, 'Bearer sk-test');
  assert.equal(r.body.model, 'gpt-4o');
  assert.equal(r.body.messages[1].content, 'Hello world');
  assert.equal(r.needsStreaming, true);
  assert.equal(r.body.stream, true);
  assert.equal(r.isThinkingModel, false);
});

test('文本请求：base URL 末尾斜杠归一（单斜杠/多斜杠/带路径/无斜杠）', () => {
  const cases = [
    ['https://host', 'https://host/chat/completions'],
    ['https://host/', 'https://host/chat/completions'],
    ['https://host/v1', 'https://host/v1/chat/completions'],
    ['https://host/v1/', 'https://host/v1/chat/completions'],
    ['https://host/v1///', 'https://host/v1/chat/completions'],
    ['https://host/proxy/v1/', 'https://host/proxy/v1/chat/completions'],
    ['https://host/proxy/v1', 'https://host/proxy/v1/chat/completions']
  ];
  for (const [apiBaseUrl, expected] of cases) {
    const r = RemoteAssembly.buildTextRequest(
      Object.assign({}, baseConfig, { apiBaseUrl }),
      'x'
    );
    assert.equal(r.url, expected, `base URL ${apiBaseUrl} 应只拼出一个分隔斜杠`);
    assert.ok(!r.url.includes('//chat'), `不得产生双斜杠路径：${r.url}`);
  }
});

test('文本请求：带尾斜杠的 base URL 不改变供应商识别', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, {
      model: 'deepseek-flash',
      apiBaseUrl: 'https://api.deepseek.com/v1/',
      disableThinking: true
    }),
    'x'
  );
  assert.equal(r.url, 'https://api.deepseek.com/v1/chat/completions');
  assert.deepEqual(r.body.thinking, { type: 'disabled' });
  assert.equal(r.body.enable_thinking, undefined);
});

test('normalizeBaseUrl / buildConnectionUrl：去掉末尾一个或多个斜杠，保留中间路径', () => {
  const cases = [
    ['https://host', 'https://host'],
    ['https://host/', 'https://host'],
    ['https://host/v1/', 'https://host/v1'],
    ['https://host/v1///', 'https://host/v1'],
    ['https://host/proxy/v1/', 'https://host/proxy/v1']
  ];
  for (const [input, normalized] of cases) {
    assert.equal(RemoteAssembly.normalizeBaseUrl(input), normalized, input);
    assert.equal(RemoteAssembly.buildConnectionUrl(input), normalized + '/models', input);
    assert.ok(!RemoteAssembly.buildConnectionUrl(input).includes('//models'));
  }
});

test('testConnection 拼 /models 前走归一函数（源码接线守卫）', () => {
  const bg = read('background.js');
  assert.match(bg, /RemoteAssembly\.buildConnectionUrl\(apiBaseUrl\)/,
    'testConnection 必须通过归一函数拼接 /models');
  assert.doesNotMatch(bg, /`\$\{apiBaseUrl\}\/models`/,
    '不得直接拼接 ${apiBaseUrl}/models（尾斜杠会产生 //models）');
});

test('文本请求：custom 模型取 customModel', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { model: 'custom', customModel: 'my-llm' }),
    'x'
  );
  assert.equal(r.body.model, 'my-llm');
});

test('文本请求：提示词自动注入目标语言与段落结构约束', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { systemPrompt: '你是一名专业翻译' }),
    'x'
  );
  assert.ok(r.body.messages[0].content.includes('目标语言：zh-CN'));
  assert.ok(r.body.messages[0].content.includes('保留原文的段落结构和换行。'));
});

test('文本请求：提示词已含目标语言时不重复注入', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { systemPrompt: '目标语言：en 你是一名专业翻译' }),
    'x'
  );
  assert.ok(!r.body.messages[0].content.includes('目标语言：zh-CN'));
});

test('文本请求：思考模型且开启思考 → needsStreaming，SiliconFlow 显式 enable_thinking', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { model: 'Qwen/Qwen3-235B-A22B', apiBaseUrl: 'https://api.siliconflow.cn/v1' }),
    'x'
  );
  assert.equal(r.isThinkingModel, true);
  assert.equal(r.needsStreaming, true);
  assert.equal(r.body.enable_thinking, true);
});

test('文本请求：思考模型但关闭思考 → 仍流式（首 token 更早）+ enable_thinking:false', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { model: 'Qwen/Qwen3-235B-A22B', disableThinking: true }),
    'x'
  );
  assert.equal(r.needsStreaming, true);
  assert.equal(r.body.stream, true);
  assert.equal(r.body.enable_thinking, false);
});

test('文本请求：非思考模型不加 thinking 参数', () => {
  const r = RemoteAssembly.buildTextRequest(baseConfig, 'x');
  assert.equal(r.body.enable_thinking, undefined);
});

test('文本请求：缺密钥抛既有文案', () => {
  assert.throws(
    () => RemoteAssembly.buildTextRequest(Object.assign({}, baseConfig, { apiKey: '' }), 'x'),
    /API密钥未设置/
  );
});

test('文本请求：缺模型抛既有文案', () => {
  assert.throws(
    () => RemoteAssembly.buildTextRequest(Object.assign({}, baseConfig, { model: '' }), 'x'),
    /模型未设置/
  );
});

// ==================== buildImageRequest：图片请求 ====================

const imageConfig = {
  imageApiKey: 'sk-img',
  imageApiBaseUrl: 'https://api.example.com/v1',
  imageModel: 'qwen-vl-max',
  imageCustomModel: '',
  imageSystemPrompt: DEFAULT_CONFIG.imageSystemPrompt,
  targetLanguage: 'zh-CN'
};

test('图片请求：Vision 格式 body（text + image_url data URL）', () => {
  const r = RemoteAssembly.buildImageRequest(imageConfig, 'BASE64DATA');
  assert.equal(r.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(r.headers.Authorization, 'Bearer sk-img');
  assert.equal(r.body.model, 'qwen-vl-max');
  assert.equal(r.body.messages[1].content[0].type, 'text');
  assert.equal(r.body.messages[1].content[1].image_url.url, 'data:image/jpeg;base64,BASE64DATA');
  assert.equal(r.body.max_tokens, 2000);
  assert.equal(r.body.enable_thinking, false);
});

test('图片请求：base URL 末尾斜杠归一（单斜杠/多斜杠/带路径/无斜杠）', () => {
  const cases = [
    ['https://host', 'https://host/chat/completions'],
    ['https://host/', 'https://host/chat/completions'],
    ['https://host/v1', 'https://host/v1/chat/completions'],
    ['https://host/v1/', 'https://host/v1/chat/completions'],
    ['https://host/v1///', 'https://host/v1/chat/completions'],
    ['https://host/proxy/v1/', 'https://host/proxy/v1/chat/completions'],
    ['https://host/proxy/v1', 'https://host/proxy/v1/chat/completions']
  ];
  for (const [imageApiBaseUrl, expected] of cases) {
    const r = RemoteAssembly.buildImageRequest(
      Object.assign({}, imageConfig, { imageApiBaseUrl }),
      'BASE64DATA'
    );
    assert.equal(r.url, expected, `base URL ${imageApiBaseUrl} 应只拼出一个分隔斜杠`);
    assert.ok(!r.url.includes('//chat'), `不得产生双斜杠路径：${r.url}`);
  }
});

test('图片请求：custom 模型取 imageCustomModel', () => {
  const r = RemoteAssembly.buildImageRequest(
    Object.assign({}, imageConfig, { imageModel: 'custom', imageCustomModel: 'my-vl' }),
    'd'
  );
  assert.equal(r.body.model, 'my-vl');
});

test('图片请求：缺密钥抛既有文案', () => {
  assert.throws(
    () => RemoteAssembly.buildImageRequest(Object.assign({}, imageConfig, { imageApiKey: '' }), 'd'),
    /图片翻译 API 密钥未设置/
  );
});

test('图片请求：缺模型抛既有文案', () => {
  assert.throws(
    () => RemoteAssembly.buildImageRequest(Object.assign({}, imageConfig, { imageModel: '' }), 'd'),
    /图片翻译模型未设置/
  );
});

// ==================== 模式枚举可测（回归锚点） ====================

test('TRANSLATION_MODE 枚举经 require 可见（双模式加载成立）', () => {
  assert.equal(TRANSLATION_MODE.REMOTE, 'remote');
  assert.equal(TRANSLATION_MODE.LOCAL, 'local');
});

// ==================== 请求体 stream 字段（思考模型必须真正流式） ====================

test('文本请求：思考模型且未关闭思考时，请求体包含 stream: true', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { model: 'deepseek-v4-pro', apiBaseUrl: 'https://api.deepseek.com/v1' }),
    'Hello'
  );
  assert.equal(r.needsStreaming, true);
  assert.equal(r.body.stream, true);
});

test('文本请求：思考模型关闭思考后依旧带 stream: true', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, {
      model: 'deepseek-v4-pro',
      apiBaseUrl: 'https://api.deepseek.com/v1',
      disableThinking: true
    }),
    'Hello'
  );
  assert.equal(r.needsStreaming, true);
  assert.equal(r.body.stream, true);
});

test('默认配置的 deepseek-flash 被识别为思考模型（否则会走 30s 非流式超时）', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, {
      model: DEFAULT_CONFIG.model,
      apiBaseUrl: DEFAULT_CONFIG.apiBaseUrl,
      disableThinking: false
    }),
    'Hello'
  );
  assert.equal(r.isThinkingModel, true);
  assert.equal(r.needsStreaming, true);
});

// ==================== 「流式输出」开关：决定权收在组装层一处 ====================

test('流式输出关闭：请求体显式 stream:false，且 needsStreaming 同步为 false', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { streamOutput: false }),
    'Hello'
  );
  assert.equal(r.body.stream, false, '关闭时必须把 stream 置为 false（网关据此回普通 JSON）');
  assert.equal(r.needsStreaming, false, '非流式请求不得再按 SSE 读取');
});

test('流式输出默认开启：配置缺 streamOutput 时仍按流式组装', () => {
  const r = RemoteAssembly.buildTextRequest(baseConfig, 'Hello');
  assert.equal(r.body.stream, true);
  assert.equal(r.needsStreaming, true);
});

test('流式输出开启（显式 true）：思考模型照常流式', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, {
      model: 'deepseek-v4-pro',
      apiBaseUrl: 'https://api.deepseek.com/v1',
      streamOutput: true
    }),
    'Hello'
  );
  assert.equal(r.body.stream, true);
  assert.equal(r.needsStreaming, true);
});

// ==================== 关闭思考：按供应商分支（字段写错 = 白等超时） ====================

function thinkingBodyFor(model, apiBaseUrl, disableThinking) {
  return RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { model: model, apiBaseUrl: apiBaseUrl, disableThinking: disableThinking }),
    'Hello'
  ).body;
}

test('关闭思考：DeepSeek 用 thinking.type', () => {
  const body = thinkingBodyFor('deepseek-flash', 'https://api.deepseek.com/v1', true);
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.enable_thinking, undefined);
});

test('关闭思考：火山方舟用 thinking.type', () => {
  const body = thinkingBodyFor('doubao-seed-2-1-lite-260915', 'https://ark.cn-beijing.volces.com/api/v3', true);
  assert.deepEqual(body.thinking, { type: 'disabled' });
});

test('关闭思考：GLM-5.3+ 无法关闭，降为 reasoning_effort=low', () => {
  const body = thinkingBodyFor('glm-5.3', 'https://open.bigmodel.cn/api/paas/v4', true);
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.thinking, undefined);
  assert.equal(body.enable_thinking, undefined);
});

test('关闭思考：Kimi K3 / MiniMax M3 / Step 同走 reasoning_effort=low', () => {
  assert.equal(thinkingBodyFor('kimi-k3.1-pro', 'https://api.moonshot.cn/v1', true).reasoning_effort, 'low');
  assert.equal(thinkingBodyFor('MiniMax-M3', 'https://api.minimax.cn/v1', true).reasoning_effort, 'low');
  assert.equal(thinkingBodyFor('step-5', 'https://api.stepfun.com/v1', true).reasoning_effort, 'low');
});

test('关闭思考：OpenRouter 用 reasoning.effort', () => {
  const body = thinkingBodyFor('deepseek/deepseek-v4.1-flash', 'https://openrouter.ai/api/v1', true);
  assert.deepEqual(body.reasoning, { effort: 'low' });
});

test('关闭思考：OpenCode 用 reasoning_effort', () => {
  const body = thinkingBodyFor('deepseek-v4-pro', 'https://opencode.ai/inference/openai/v1', true);
  assert.equal(body.reasoning_effort, 'low');
});

test('关闭思考：腾讯混元用 /no_think 指令', () => {
  const body = thinkingBodyFor('hunyuan-a13b', 'https://api.hunyuan.cloud.tencent.com/v1', true);
  assert.equal(body.messages[1].content, '/no_think\nHello');
});

test('关闭思考：DashScope 仍入 enable_thinking=false（回归保护）', () => {
  const body = thinkingBodyFor('qwen4-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1', true);
  assert.equal(body.enable_thinking, false);
});

test('翻译专用模型（qwen-mt / doubao-seed-translation）不被当作思考模型，但仍流式', () => {
  const translateOnly = [
    ['qwen-mt-plus', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
    ['qwen-mt-flash', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
    ['doubao-seed-translation-250915', 'https://ark.cn-beijing.volces.com/api/v3']
  ];
  for (const [model, apiBaseUrl] of translateOnly) {
    const r = RemoteAssembly.buildTextRequest(
      Object.assign({}, baseConfig, { model, apiBaseUrl, disableThinking: false }),
      'Hello'
    );
    assert.equal(r.isThinkingModel, false, `${model} 不应被识别为思考模型`);
    assert.equal(r.body.stream, true, `${model} 仍按流式请求`);
    assert.equal(r.needsStreaming, true);
  }
  // 对照：真正的思考模型必须被识别为 true，删掉分类差异时这里会红
  const control = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, {
      model: 'deepseek-v4-pro',
      apiBaseUrl: 'https://api.deepseek.com/v1',
      disableThinking: false
    }),
    'Hello'
  );
  assert.equal(control.isThinkingModel, true, '思考模型对照组应为 true');
});

test('文本请求：普通模型同样带 stream: true（远程文本请求一律流式）', () => {
  const r = RemoteAssembly.buildTextRequest(baseConfig, 'Hello');
  assert.equal(r.body.stream, true);
  assert.equal(r.needsStreaming, true);
});
