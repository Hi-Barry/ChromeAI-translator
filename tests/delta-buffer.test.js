/**
 * 增量合并缓冲测试 — 50ms 节流合并写入 / 完成时整段写一次
 *
 * 接缝：注入 onRender 回调 + node 假定时器；断言外部可观察的渲染次序与内容，
 * 不关心内部定时器句柄或累积字段。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DeltaBuffer } = require('../delta-buffer.js');

function setup() {
  const renders = [];
  const buffer = DeltaBuffer.create({
    interval: 50,
    onRender: (text) => renders.push(text)
  });
  return { buffer, renders };
}

test('分片密集到达：一个节流窗口内只渲染一次，内容是合并后的全文', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { buffer, renders } = setup();

  buffer.push('你');
  t.mock.timers.tick(10);
  buffer.push('好');
  t.mock.timers.tick(10);
  buffer.push('世');
  assert.deepEqual(renders, [], '窗口未到不得渲染');

  t.mock.timers.tick(30); // 首个 push 后累计 50ms
  assert.deepEqual(renders, ['你好世'], '三次增量合并为一次写入');
});

test('窗口结束后新到的增量重新开始计时，渲染累积全文', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { buffer, renders } = setup();

  buffer.push('你');
  t.mock.timers.tick(50);
  assert.deepEqual(renders, ['你']);

  buffer.push('好');
  t.mock.timers.tick(50);
  assert.deepEqual(renders, ['你', '你好'], '后续窗口渲染累积全文（整段重写，幂等）');
});

test('完成时整段写一次：取消未触发的节流渲染并立即渲染最终全文', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { buffer, renders } = setup();

  buffer.push('半');
  t.mock.timers.tick(20);
  buffer.finish('完整译文');

  assert.deepEqual(renders, ['完整译文'], '完成写入只有一次，且是最终全文');
  t.mock.timers.tick(100);
  assert.deepEqual(renders, ['完整译文'], '结束后不得再补一次节流渲染');
});

test('已渲染过中间态时，完成仍整段写一次（流式末片可能早于 done 到达）', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { buffer, renders } = setup();

  buffer.push('全');
  t.mock.timers.tick(50);
  buffer.push('文');
  buffer.finish('全文');
  t.mock.timers.tick(100);

  assert.deepEqual(renders, ['全', '全文']);
});

test('finish 在没有任何增量时也渲染一次（全量降级路径：整段即一个增量）', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { buffer, renders } = setup();
  buffer.finish('网关返回的整段译文');
  assert.deepEqual(renders, ['网关返回的整段译文']);
});

test('cancel：丢弃未触发的渲染（代际失效 / 错误路径不写入）', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { buffer, renders } = setup();
  buffer.push('未完成');
  buffer.cancel();
  t.mock.timers.tick(100);
  assert.deepEqual(renders, []);
});
