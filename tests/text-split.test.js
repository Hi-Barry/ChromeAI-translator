/**
 * T1 - 文本切分策略测试
 * 只测模块界面（splitSentences / needsSplitting / SPLIT_THRESHOLD 的外部行为）
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { splitSentences, needsSplitting, SPLIT_THRESHOLD } = require('../text-split.js');

test('短文本（≤阈值）不需要切分', () => {
  assert.strictEqual(needsSplitting('short text'), false);
  assert.strictEqual(needsSplitting('x'.repeat(SPLIT_THRESHOLD)), false);
});

test('超过阈值需要切分', () => {
  assert.strictEqual(needsSplitting('x'.repeat(SPLIT_THRESHOLD + 1)), true);
});

test('英文按句切分并保留标点', () => {
  const chunks = splitSentences('Hello world. This is a test. Another one!');
  assert.deepStrictEqual(chunks, ['Hello world.', 'This is a test.', 'Another one!']);
});

test('英文缩写不误切（Mr. Smith）', () => {
  const chunks = splitSentences('Mr. Smith went home. He slept.');
  assert.deepStrictEqual(chunks, ['Mr. Smith went home.', 'He slept.']);
});

test('中文按句末标点切分', () => {
  const chunks = splitSentences('第一句。第二句！第三句？ 第四句');
  assert.deepStrictEqual(chunks, ['第一句。', '第二句！', '第三句？', '第四句']);
});

test('无标点文本保持单段', () => {
  const chunks = splitSentences('no punctuation here at all');
  assert.deepStrictEqual(chunks, ['no punctuation here at all']);
});

test('句间空白不丢失（join 后仍可读）', () => {
  const chunks = splitSentences('One. Two. Three.');
  assert.strictEqual(chunks.join(' '), 'One. Two. Three.');
});
