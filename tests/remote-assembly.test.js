/**
 * 远程 LLM 请求组装模块测试 — URL/headers/prompt/模型选择/思考参数各分支
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RemoteAssembly } = require('../remote-assembly.js');
const { TRANSLATION_MODE, DEFAULT_CONFIG } = require('../config.js');

const baseConfig = {
  apiKey: 'sk-test',
  apiBaseUrl: 'https://api.example.com/v1',
  model: 'deepseek-chat',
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
  assert.equal(r.body.model, 'deepseek-chat');
  assert.equal(r.body.messages[1].content, 'Hello world');
  assert.equal(r.needsStreaming, false);
  assert.equal(r.isThinkingModel, false);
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

test('文本请求：思考模型但关闭思考 → 非流式 + enable_thinking:false', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { model: 'Qwen/Qwen3-235B-A22B', disableThinking: true }),
    'x'
  );
  assert.equal(r.needsStreaming, false);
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
    Object.assign({}, baseConfig, { model: 'deepseek-reasoner' }),
    'Hello'
  );
  assert.equal(r.needsStreaming, true);
  assert.equal(r.body.stream, true);
});

test('文本请求：思考模型但关闭思考时，不带 stream 字段', () => {
  const r = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { model: 'deepseek-reasoner', disableThinking: true }),
    'Hello'
  );
  assert.equal(r.needsStreaming, false);
  assert.equal(Object.prototype.hasOwnProperty.call(r.body, 'stream'), false);
});

test('文本请求：普通模型不带 stream 字段', () => {
  const r = RemoteAssembly.buildTextRequest(baseConfig, 'Hello');
  assert.equal(Object.prototype.hasOwnProperty.call(r.body, 'stream'), false);
});
