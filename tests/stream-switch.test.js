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

test('streamOutput 的决定权只有一处：组装层按开关决定 stream:true / needsStreaming', () => {
  const assembly = read('remote-assembly.js');
  assert.match(assembly, /config\.streamOutput/, '组装层必须读取 streamOutput');
  assert.match(assembly, /stream:\s*streamEnabled|stream:\s*false/, '关闭时请求体必须带 stream:false');
  assert.match(assembly, /needsStreaming/, '组装层必须同时决定 needsStreaming');

  // 调用方不得再覆写组装结果：两处决定流式与否＝规则分叉，迟早漂移
  const bg = read('background.js');
  assert.doesNotMatch(bg, /assembled\.body\.stream\s*=/, 'background.js 不得覆写组装层的 body.stream');
  assert.doesNotMatch(bg, /assembled\.needsStreaming\s*=/, 'background.js 不得覆写组装层的 needsStreaming');
  assert.match(bg, /needsStreaming/, 'background.js 仍须按组装结果决定读取路径（SSE / JSON）');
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
