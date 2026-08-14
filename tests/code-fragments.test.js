/**
 * 内联 <code> 占位符模块测试 — 占位符生成与还原
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CodeFragments } = require('../code-fragments.js');

test('placeholder 生成序号格式', () => {
  assert.equal(CodeFragments.placeholder(0), '[[c0]]');
  assert.equal(CodeFragments.placeholder(12), '[[c12]]');
});

test('restore 把占位符还原为原始代码片段', () => {
  const text = '健康检查。[[c0]] 自动修复。[[c1]] 联网验证事实。';
  const result = CodeFragments.restore(text, ['--fix', '--deep']);
  assert.equal(result, '健康检查。--fix 自动修复。--deep 联网验证事实。');
});

test('restore 多次出现的同一占位符全部还原', () => {
  const result = CodeFragments.restore('[[c0]] 与 [[c0]]', ['--fix']);
  assert.equal(result, '--fix 与 --fix');
});

test('restore 缺失索引的占位符原样保留（防信息丢失）', () => {
  const result = CodeFragments.restore('abc [[c5]] def', ['--fix']);
  assert.equal(result, 'abc [[c5]] def');
});

test('restore 无占位符的文本原样返回', () => {
  const result = CodeFragments.restore('普通译文', ['--fix']);
  assert.equal(result, '普通译文');
});
