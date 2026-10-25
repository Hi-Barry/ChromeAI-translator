/**
 * 请求代际模块测试 — 只测对外行为（令牌有效性），不碰内部计数实现
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { RequestGeneration } = require('../request-generation.js');

test('首个 begin 得到的令牌是当前代际', () => {
  const gen = RequestGeneration.create();
  const t1 = gen.begin();
  assert.strictEqual(gen.isCurrent(t1), true);
});

test('第二次 begin 使旧令牌失效', () => {
  const gen = RequestGeneration.create();
  const t1 = gen.begin();
  const t2 = gen.begin();
  assert.strictEqual(gen.isCurrent(t1), false);
  assert.strictEqual(gen.isCurrent(t2), true);
});

test('invalidate 使所有已发出令牌失效（还原语义）', () => {
  const gen = RequestGeneration.create();
  const t1 = gen.begin();
  gen.invalidate();
  assert.strictEqual(gen.isCurrent(t1), false);
});

test('invalidate 后新请求仍然有效（还原后可以继续翻译）', () => {
  const gen = RequestGeneration.create();
  gen.begin();
  gen.invalidate();
  const t2 = gen.begin();
  assert.strictEqual(gen.isCurrent(t2), true);
});

test('未知令牌永远不是当前的', () => {
  const gen = RequestGeneration.create();
  gen.begin();
  gen.begin();
  assert.strictEqual(gen.isCurrent(0), false);
  assert.strictEqual(gen.isCurrent(99), false);
  assert.strictEqual(gen.isCurrent(undefined), false);
});

test('epoch 不推进代际：并发请求共享同一代且互不作废', () => {
  const gen = RequestGeneration.create();
  const a = gen.epoch();
  const b = gen.epoch();
  assert.strictEqual(a, b);
  assert.strictEqual(gen.isCurrent(a), true);
  assert.strictEqual(gen.isCurrent(b), true);
});

test('invalidate 让所有 epoch 令牌一起失效，之后新 epoch 有效', () => {
  const gen = RequestGeneration.create();
  const a = gen.epoch();
  gen.invalidate();
  assert.strictEqual(gen.isCurrent(a), false);
  const b = gen.epoch();
  assert.strictEqual(gen.isCurrent(b), true);
});

test('两个实例互不影响（弹窗与区块翻译生命周期独立）', () => {
  const popup = RequestGeneration.create();
  const page = RequestGeneration.create();
  const p1 = popup.begin();
  page.begin();
  page.invalidate();
  assert.strictEqual(popup.isCurrent(p1), true);
});
