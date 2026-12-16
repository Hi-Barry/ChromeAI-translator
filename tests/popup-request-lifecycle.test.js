/**
 * 弹窗请求生命周期守卫（#72 两轴评审 P1）
 *
 * content.js 是经典脚本 IIFE，node 里无法整体加载；仓内既有做法是用源码级守卫固定
 * 「接线」这类无法纯逻辑测试的契约（见 tests/retranslate.test.js / tests/prefetch-wiring.test.js）。
 * 这里固定两条行为：
 *   1. 重新翻译 / 原地更新新选中时，必须**真正中止**上一轮在途请求，而不只是推进代际——
 *      代际只让迟到结果不写 UI，后台的 fetch 仍在白烧配额（长连接上还有预取请求，不能用 cancelAll）；
 *   2. 选区预取的去重必须区分「进行中」与「已完成」：取消/失败后再次选中同一段文本要能重新预取。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const readSource = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** 截取从 anchor 起、到 endMarker 前的源码片段 */
function functionBody(src, anchor, endMarker) {
  const start = src.indexOf(anchor);
  assert.ok(start >= 0, `源码缺少 ${anchor}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end > start, `找不到 ${anchor} 的结束标记 ${endMarker}`);
  return src.slice(start, end);
}

test('重新翻译：先中止上一轮在途请求，再发起本轮', () => {
  const src = readSource('content.js');
  const body = functionBody(src, 'function retranslateCurrent', '// ==================== 弹窗固定');
  const cancelAt = body.indexOf('cancelPopupStreamRequests()');
  assert.ok(cancelAt >= 0, '重新翻译必须中止上一轮弹窗请求（否则两路增量抢同一块结果区）');
  assert.ok(cancelAt < body.indexOf('prefetchLimiter.run('),
    '中止必须发生在新请求发出之前');
  // 注释与实现不得再互相矛盾：代际只丢弃迟到消息，不中止后台 fetch
  assert.match(body, /中止|cancelPopupStreamRequests/, '注释必须说明这里真正中止了在途请求');
});

test('新选中原地更新：先中止上一轮在途请求，再发新一轮', () => {
  const src = readSource('content.js');
  const body = functionBody(src, 'function reusePopupForNewTranslation', '// ==================== 文本选择处理');
  const cancelAt = body.indexOf('cancelPopupStreamRequests()');
  assert.ok(cancelAt >= 0, '选中新文本时必须先中止上一轮弹窗请求');
  const firstRequest = body.indexOf('translateWithCache(');
  assert.ok(firstRequest >= 0, '缺少新一轮翻译调用');
  assert.ok(cancelAt < firstRequest, '中止必须发生在新请求之前');
});

test('中止只针对弹窗自己的句柄，绝不能用 cancelAll 连坐预取', () => {
  const src = readSource('content.js');
  const cancelBody = functionBody(src, 'function cancelPopupStreamRequests', '// ==================== 弹窗尺寸管理');
  assert.match(cancelBody, /popupStreamRequests/, '必须只遍历弹窗自己的在途句柄');
  assert.ok(!/streamClient\.cancelAll\(/.test(cancelBody), 'cancelAll 会连带杀掉同一条连接上的预取请求');
});

test('选区预取去重：用「进行中/已完成」状态机，而不是一次性 Set', () => {
  const body = functionBody(readSource('content.js'), 'function startSelectionPrefetch', 'function createSelectionIcon');
  assert.match(body, /prefetchAttempts\.begin\(/, '发车前必须登记一次尝试（进行中/已完成分开记）');
  assert.match(body, /prefetchAttempts\.succeed\(/, '成功后才能永久去重');
  assert.match(body, /prefetchAttempts\.fail\(/, '取消/失败必须释放，允许再次预取');
  assert.ok(!/prefetchedTexts/.test(body), '一次性 Set 会把取消/失败也记成「已预取」');
});

test('缓存命中/完成路径直调 renderCompletedText，转发层只剩 e2e 兼容别名', () => {
  const src = readSource('content.js');
  assert.ok((src.match(/renderCompletedText\(/g) || []).length >= 5,
    '缓存命中与流式完成路径必须直调 renderCompletedText');
  // smoke.mjs 在隔离世界直接调用该全局函数（不能改 smoke）：只保留定义，不得再有生产调用
  assert.strictEqual((src.match(/updateTranslationResult\(/g) || []).length, 1,
    '除 e2e 兼容别名定义外不得再有转发调用');
  assert.match(src, /function updateTranslationResult\(translation\) \{\s*\n\s*renderCompletedText\(translation\);/,
    '兼容别名只转发到 renderCompletedText');
});
