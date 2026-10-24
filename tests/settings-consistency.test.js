/**
 * 设置状态一致性守卫（issue #26）
 *
 * 曾经：设置页不监听 storage 变化，导致同一屏出现「远程已选中 / 已降级·离线 /
 * 未配置 API 密钥」三条互相矛盾的提示；页头版本号硬编码 v1.5 与 manifest 漂移。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

function readSource(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

test('设置页监听 chrome.storage.onChanged（外部变更必须同步到界面）', () => {
  const src = readSource('options.js');
  assert.match(src, /chrome\.storage\.onChanged\.addListener/, 'options.js 必须监听 storage 变更');
  assert.match(src, /areaName !== 'sync'/, '只应处理 sync 区变更');
});

test('外部变更不得覆盖正在编辑的控件', () => {
  const src = readSource('options.js');
  assert.match(src, /document\.activeElement/, '必须以 activeElement 判定聚焦控件');
  assert.match(src, /function isFocused/, '必须有聚焦判定函数');
});

test('页头版本号来自 manifest，HTML 中不硬编码版本', () => {
  const html = readSource('options.html');
  const js = readSource('options.js');
  assert.ok(!/v\d+\.\d+/.test(html), 'options.html 不应出现硬编码版本号');
  assert.match(js, /chrome\.runtime\.getManifest\(\)\.version/, '版本号必须从 manifest 读取');
  assert.match(html, /id="appVersion"/, 'HTML 需保留版本号占位元素');
});

test('侧边栏显示当前引擎，并在降级时可跳转设置页', () => {
  const html = readSource('sidepanel.html');
  const js = readSource('sidepanel.js');
  assert.match(html, /id="engineIndicator"/, 'sidepanel.html 缺少引擎指示器');
  assert.match(js, /engineIndicator/, 'sidepanel.js 未渲染引擎指示器');
  assert.match(js, /openOptionsPage/, '降级提示应可跳转设置页');
  assert.match(js, /chrome\.storage\.onChanged\.addListener/, '侧边栏应随配置变化更新');
});
