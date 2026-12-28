/**
 * 「流式输出」开关（streamOutput）守卫
 *
 * 规格 #72 的逃生门：第三方代理在流式下直接报错时，用户能一键退回原来的
 * 「一次性返回、一次性渲染」行为。新增 storage 配置项按仓库约定五处同步：
 * 默认值 / 设置页控件 / 设置页读写与保存白名单 / 后台读取 / 变更监听。
 *
 * 纯默认值可从 config.js 直接断言；接线部分用源码级守卫固定（后台是 SW，
 * 行为由 scripts/e2e/smoke.mjs 在真实 Chrome 里验证）。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

test('streamOutput 默认开启（关掉才需要用户显式操作）', () => {
  const { DEFAULT_CONFIG } = require('../config.js');
  assert.equal(DEFAULT_CONFIG.streamOutput, true);
});

test('设置页提供「流式输出」勾选框（含逃生门说明）', () => {
  const html = read('options.html');
  assert.match(html, /<input[^>]+type="checkbox"[^>]+id="streamOutput"/, 'options.html 缺少 streamOutput 勾选框');
  assert.match(html, /流式输出/, '勾选框必须有可读文案');
  assert.match(html, /代理|gateway|兼容端点/, '需要说明这是「代理不支持流式时」的逃生门');
});

test('设置页读写与保存白名单包含 streamOutput', () => {
  const js = read('options.js');
  assert.match(js, /streamOutput:\s*document\.getElementById\('streamOutput'\)/, 'dom 未引用勾选框');
  assert.match(js, /applyChecked\(dom\.streamOutput/, 'renderConfig 未回填勾选框状态');
  assert.match(js, /streamOutput:\s*dom\.streamOutput\.checked/, 'saveSettings 未写入 streamOutput');
});

test('streamOutput 的决定权只有一处：同一开关变量同时推导 body.stream 与 needsStreaming', () => {
  // 回归变异（旧守卫的假绿）：
  // - 把 stream 写死为 true/false（永久开启/关闭流式）
  // - 把 stream 与 needsStreaming 拆成两处独立决定
  // - 用 stream:false 字面量顶替开关变量（旧正则 stream:\s*false 备选会放行）
  const assembly = read('remote-assembly.js');
  const buildStart = assembly.indexOf('function buildTextRequest');
  const buildEnd = assembly.indexOf('function buildImageRequest');
  assert.ok(buildStart > 0 && buildEnd > buildStart, '缺少 buildTextRequest');
  const build = assembly.slice(buildStart, buildEnd);

  // 1) 开关只读一次，且默认开启（只有显式 false 才关闭）
  const reads = build.match(/config\.streamOutput\b/g) || [];
  assert.strictEqual(reads.length, 1, 'buildTextRequest 必须只在一处读取 config.streamOutput');
  const decl = build.match(
    /(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*config\.streamOutput\s*!==\s*false\s*;/
  );
  assert.ok(decl, '必须把 config.streamOutput 收进开关变量（undefined 视为开启，仅 false 关闭）');
  const toggle = decl[1];

  // 开关变量只允许在声明处赋值一次，避免被中途覆写而与需求脱节
  const toggleAssignments = build.match(new RegExp(`\\b${toggle}\\s*=(?!=)`, 'g')) || [];
  assert.strictEqual(toggleAssignments.length, 1, `开关变量 ${toggle} 只应在声明处赋值一次`);

  // 2) 请求体 stream 字段必须直接引用同一开关变量，禁止字面量硬编码
  //    只检查 requestBody 对象字面量，避免注释里的 "stream:false" 造成假匹配
  const bodyStart = build.indexOf('var requestBody = {');
  const bodyEnd = build.indexOf('};', bodyStart);
  assert.ok(bodyStart > 0 && bodyEnd > bodyStart, '缺少 requestBody 对象字面量');
  const requestBodyLiteral = build.slice(bodyStart, bodyEnd);
  assert.match(requestBodyLiteral, new RegExp(`\\bstream\\s*:\\s*${toggle}\\b`),
    `请求体 stream 必须由开关变量 ${toggle} 推导，不得写死字面量`);
  assert.doesNotMatch(requestBodyLiteral, /\bstream\s*:\s*(?:true|false)\b/,
    '请求体 stream 不得是 true/false 字面量（会绕过 streamOutput 开关）');

  // 3) needsStreaming 必须与 body.stream 同源推导，不得另起一套判断或写死
  assert.match(build, new RegExp(`(?:var|let|const)\\s+needsStreaming\\s*=\\s*${toggle}\\s*;`),
    `needsStreaming 必须直接由同一开关变量 ${toggle} 推导`);
  assert.match(build, /return\s*\{[\s\S]*\bneedsStreaming\s*:\s*needsStreaming\b/,
    '返回值必须带出 needsStreaming');
  assert.doesNotMatch(build, /\bneedsStreaming\s*=\s*(?:true|false)\b/,
    'needsStreaming 不得写死字面量');

  // 调用方不得再覆写组装结果：两处决定流式与否＝规则分叉，迟早漂移
  const bg = read('background.js');
  assert.doesNotMatch(bg, /assembled\.body\.stream\s*=/, 'background.js 不得覆写组装层的 body.stream');
  assert.doesNotMatch(bg, /assembled\.needsStreaming\s*=/, 'background.js 不得覆写组装层的 needsStreaming');
  assert.match(bg, /needsStreaming/, 'background.js 仍须按组装结果决定读取路径（SSE / JSON）');
});

test('streamOutput 行为：开启（true 或缺省）时 body.stream 与 needsStreaming 同为 true', () => {
  const { RemoteAssembly } = require('../remote-assembly.js');
  const { DEFAULT_CONFIG } = require('../config.js');
  const baseConfig = {
    apiKey: 'sk-test',
    apiBaseUrl: 'https://api.example.com/v1',
    model: 'gpt-4o',
    customModel: '',
    targetLanguage: 'zh-CN',
    systemPrompt: DEFAULT_CONFIG.systemPrompt,
    disableThinking: false
  };
  // 永久写死关闭的变异会在这里变红
  const on = RemoteAssembly.buildTextRequest(
    Object.assign({}, baseConfig, { streamOutput: true }), 'Hello'
  );
  assert.equal(on.body.stream, true);
  assert.equal(on.needsStreaming, true);
  const missing = RemoteAssembly.buildTextRequest(baseConfig, 'Hello');
  assert.equal(missing.body.stream, true, '缺省 streamOutput 必须按开启处理');
  assert.equal(missing.needsStreaming, true, '缺省 streamOutput 必须按开启处理');
});

test('streamOutput 行为：关闭时 body.stream 与 needsStreaming 同步为 false', () => {
  const { RemoteAssembly } = require('../remote-assembly.js');
  const { DEFAULT_CONFIG } = require('../config.js');
  const off = RemoteAssembly.buildTextRequest({
    apiKey: 'sk-test',
    apiBaseUrl: 'https://api.example.com/v1',
    model: 'deepseek-v4-pro',
    customModel: '',
    targetLanguage: 'zh-CN',
    systemPrompt: DEFAULT_CONFIG.systemPrompt,
    disableThinking: false,
    streamOutput: false
  }, 'Hello');
  // 永久写死开启的变异会在这里变红；两者不同步的变异也会被任一条抓住
  assert.equal(off.body.stream, false, '关闭时必须把 stream 置为 false（网关据此回普通 JSON）');
  assert.equal(off.needsStreaming, false, '非流式请求不得再按 SSE 读取');
});

test('后台把长连接的中止信号传给 HTTP 深模块（三个中止点靠它生效）', () => {
  const bg = read('background.js');
  assert.match(bg, /handlers\.signal|handlers && handlers\.signal/, 'background 必须使用长连接提供的中止信号');
  assert.match(bg, /signal:\s*signal/, 'request opts 必须携带外部中止信号');
});

test('背景错误归一保留「部分内容」，中止时静默（不提示用户）', () => {
  const bg = read('background.js');
  assert.match(bg, /error\.partial/, '必须从 HTTP 深模块的错误里取出 partial');
  assert.match(bg, /\.partial\s*=/, '归一后的错误对象必须带出部分内容');
  assert.match(bg, /aborted/, '中止错误必须单独识别（静默处理，不弹错误条）');
});

test('内容脚本监听 streamOutput 变更并在关闭时走一次性通道', () => {
  const content = read('content.js');
  assert.match(content, /streamOutput:\s*DEFAULT_CONFIG\.streamOutput/, 'loadUIConfig 必须读取 streamOutput');
  assert.match(content, /changes\.streamOutput/, '必须监听 streamOutput 变更');
  assert.match(content, /streamOutput === false/, '关闭时必须走一次性返回路径（旧路径保持可用）');
});

test('流式光标在 prefers-reduced-motion 下关闭', () => {
  const css = read('translator-popup.css');
  assert.match(css, /\.translator-cursor/, '缺少流式光标样式');
  const reduced = css.slice(css.indexOf('prefers-reduced-motion'));
  assert.match(reduced, /\.translator-cursor/, '减少动效时流式光标必须一并关闭');
});

test('半截译文有灰化态与错误条（保留可复制内容）', () => {
  const css = read('translator-popup.css');
  assert.match(css, /\.translated-text\.is-partial|\.is-partial\b/, '缺少半截译文灰化样式');
  assert.match(css, /\.translator-errorbar/, '缺少错误条样式');
  const content = read('content.js');
  assert.match(content, /is-partial/, 'content.js 必须给半截译文打灰化标记');
  assert.match(content, /translator-errorbar/, 'content.js 必须渲染错误条');
  assert.match(content, /translator-retry-action|retry-action/, '错误条内必须有重试按钮');
});

test('流式期间标记忙碌并暂停播报，完成时只播一次', () => {
  const content = read('content.js');
  assert.match(content, /aria-busy/, '结果区流式期间必须标记忙碌');
  assert.match(content, /aria-live/, '必须在完成时恢复播报');
});
