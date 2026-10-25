/**
 * T2 - SSE 流解析测试
 * 只测模块界面（parseSSEContent 的输入 chunk 序列 → 输出 content 的外部行为）
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { parseSSEContent } = require('../sse-parser.js');

function enc(str) {
  return new TextEncoder().encode(str);
}

function sse(dataLines) {
  return dataLines.map((d) => 'data: ' + JSON.stringify(d) + '\n').join('');
}

function chunk(dataLines) {
  return enc(sse(dataLines));
}

test('单 chunk 基本解析', () => {
  const out = parseSSEContent([
    chunk([{ choices: [{ delta: { content: '你' } }] }, { choices: [{ delta: { content: '好' } }] }])
  ]);
  assert.strictEqual(out, '你好');
});

test('多 chunk 分块边界', () => {
  const full = sse([
    { choices: [{ delta: { content: '第一部分' } }] },
    { choices: [{ delta: { content: '第二部分' } }] },
    { choices: [{ delta: { content: '' } }] }
  ]);
  const bytes = enc(full);
  const mid = Math.floor(bytes.length / 2);
  const out = parseSSEContent([bytes.slice(0, mid), bytes.slice(mid)]);
  assert.strictEqual(out, '第一部分第二部分');
});

test('多字节字符跨 chunk 结尾不丢失（flush）', () => {
  // '界' 的 UTF-8 是 3 字节；把整段切成两半，让多字节字符恰好被切断
  const full = enc('data: {"choices":[{"delta":{"content":"世界"}}]}\n');
  const cut = Math.floor(full.length / 3);
  const out = parseSSEContent([full.slice(0, cut), full.slice(cut)]);
  assert.strictEqual(out, '世界');
});

test('注释行与 keep-alive 被跳过', () => {
  const out = parseSSEContent([
    enc(': ping\n: keep-alive\n' + sse([{ choices: [{ delta: { content: 'ok' } }] }]) + ': done\n')
  ]);
  assert.strictEqual(out, 'ok');
});

test('[DONE] 停止，后续内容忽略', () => {
  const out = parseSSEContent([
    chunk([
      { choices: [{ delta: { content: 'a' } }] },
      { choices: [{ delta: { content: 'b' } }] }
    ]),
    enc('data: [DONE]\n'),
    chunk([{ choices: [{ delta: { content: 'c' } }] }])
  ]);
  assert.strictEqual(out, 'ab');
});

test('无法解析的行被静默跳过', () => {
  const out = parseSSEContent([
    enc('data: {invalid json\n' + sse([{ choices: [{ delta: { content: 'x' } }] }]))
  ]);
  assert.strictEqual(out, 'x');
});

test('reasoning_content 被忽略，只累积 content', () => {
  const out = parseSSEContent([
    chunk([
      { choices: [{ delta: { reasoning_content: '思考过程' } }] },
      { choices: [{ delta: { content: '译文' } }] }
    ])
  ]);
  assert.strictEqual(out, '译文');
});

test('空流返回空串', () => {
  assert.strictEqual(parseSSEContent([]), '');
});

// ==================== 前缀宽容（SSE 规范允许 data: 后无空格） ====================

test('data: 后无空格也能解析（网关常见写法）', () => {
  const body = 'data:{"choices":[{"delta":{"content":"无空格"}}]}\n\n';
  assert.strictEqual(parseSSEContent([enc(body)]), '无空格');
});

test('混合前缀：data: 与 data: 空格并存', () => {
  const body =
    'data: {"choices":[{"delta":{"content":"A"}}]}\n' +
    'data:{"choices":[{"delta":{"content":"B"}}]}\n';
  assert.strictEqual(parseSSEContent([enc(body)]), 'AB');
});

test('[DONE] 无空格写法也能正确停止且不污染内容', () => {
  const body =
    'data:{"choices":[{"delta":{"content":"前"}}]}\n' +
    'data:[DONE]\n' +
    'data:{"choices":[{"delta":{"content":"不该出现"}}]}\n';
  assert.strictEqual(parseSSEContent([enc(body)]), '前');
});

test('只有非 SSE 行时返回空字符串（供上层回退或报错）', () => {
  const body = '{"choices":[{"message":{"content":"普通JSON"}}]}';
  assert.strictEqual(parseSSEContent([enc(body)]), '');
});
