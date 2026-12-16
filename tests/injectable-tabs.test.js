/**
 * 本地 AI 注入目标选择（审计 P1）
 *
 * 事故背景：侧边栏/PDF viewer 发起本地翻译时没有 sender.tab，后台按 `tab.id` 升序
 * 取第一个 http 页注入——用户原文会被送进用户根本没在看的站点。
 * 规则抽成 InjectableTabs 纯模块（node 可测），这里断言候选集合与顺序，
 * 以及 background.js 的接线（先查当前窗口活动页，而不是直接排 id）。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { InjectableTabs } = require('../injectable-tabs.js');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const tab = (id, url) => ({ id, url });

test('活动标签页优先：即便它的 id 不是最小的（用户正在看的那一页）', () => {
  const tabs = [
    tab(1, 'https://id-smallest-but-not-active.example/'),
    tab(2, 'https://another-one.example/'),
    tab(9, 'https://active-page.example/')
  ];
  assert.deepStrictEqual(
    InjectableTabs.selectInjectableTabs(tabs, { activeTabId: 9 }),
    [9, 1, 2],
    '活动页必须排在最前，其余按 id 升序'
  );
});

test('没有活动页信息时按 id 升序兜底（行为可预测）', () => {
  const tabs = [
    tab(7, 'https://b.example/'),
    tab(3, 'https://a.example/'),
    tab(5, 'https://c.example/')
  ];
  assert.deepStrictEqual(InjectableTabs.selectInjectableTabs(tabs, {}), [3, 5, 7]);
  assert.deepStrictEqual(
    InjectableTabs.selectInjectableTabs(tabs, { activeTabId: null }),
    [3, 5, 7]
  );
});

test('活动页是扩展页/被排除时退回稳定顺序，且不选发起方自己', () => {
  const tabs = [
    tab(4, 'chrome-extension://abcdefghijklmnop/pdf-viewer.html'),
    tab(6, 'https://only-candidate.example/')
  ];
  assert.deepStrictEqual(
    InjectableTabs.selectInjectableTabs(tabs, { excludeTabId: 4, activeTabId: 4 }),
    [6],
    '扩展页（活动页或发起方）绝不能被选为注入目标'
  );
  assert.deepStrictEqual(
    InjectableTabs.selectInjectableTabs(tabs, { excludeTabId: 6, activeTabId: 6 }),
    [],
    '唯一的普通页就是发起方时没有可注入目标（调用方据此降级）'
  );
});

test('不可注入的页面类型一律排除：chrome:// / 扩展页 / file: / about:', () => {
  const tabs = [
    tab(1, 'chrome://extensions/'),
    tab(2, 'chrome-extension://abcdefghijklmnop/sidepanel.html'),
    tab(3, 'file:///C:/docs/spec.pdf'),
    tab(4, 'about:blank'),
    tab(5, 'https://ok.example/'),
    tab(6, 'http://plain-http.example/')
  ];
  assert.deepStrictEqual(InjectableTabs.selectInjectableTabs(tabs, {}), [5, 6]);
  assert.strictEqual(InjectableTabs.isInjectableUrl(undefined), false);
  assert.strictEqual(InjectableTabs.isInjectableUrl('chrome://newtab'), false);
  assert.strictEqual(InjectableTabs.isInjectableUrl('chrome-extension://x/y.html'), false);
  assert.strictEqual(InjectableTabs.isInjectableUrl('https://example.com'), true);
  assert.strictEqual(InjectableTabs.isInjectableUrl('http://example.com'), true);
});

test('重复/缺 id 的标签页不会产生重复候选', () => {
  const tabs = [tab(2, 'https://a.example/'), tab(2, 'https://a.example/'), { url: 'https://no-id.example/' }];
  assert.deepStrictEqual(InjectableTabs.selectInjectableTabs(tabs, { activeTabId: 2 }), [2]);
});

// ==================== background.js 接线 ====================

test('接线：background.js 先查当前窗口活动页，再用纯模块排候选', () => {
  const src = read('background.js');
  assert.match(src, /chrome\.tabs\.query\(\{\s*active:\s*true,\s*lastFocusedWindow:\s*true\s*\}\)/,
    '必须查询「当前窗口的活动标签页」，不能只按 tab.id 升序取第一个');
  assert.match(src, /InjectableTabs\.selectInjectableTabs\(/, '候选排序必须走可测的纯模块');
  assert.match(src, /importScripts\([\s\S]*?injectable-tabs\.js/, 'service worker 必须加载注入目标选择模块');
});
