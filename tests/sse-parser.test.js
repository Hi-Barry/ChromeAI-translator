/**
 * T2 - SSE 流解析测试
 * 只测模块界面（parseSSEContent 的输入 chunk 序列 → 输出 content 的外部行为）
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { parseSSEContent, createSSEParser } = require('../sse-parser.js');

function enc(str) {
  return new TextEncoder().encode(str);
}

function sse(dataLines) {
  return dataLines.map((d) => 'data: ' + JSON.stringify(d) + '\n').join('');
}

function chunk(dataLines) {
  return enc(sse(dataLines));
}

/**
 * 计算切点字节偏移：严格落在 text 中某个多字节字符的 UTF-8 编码内部。
 * 回归变异防线：若切点落在 ASCII 上，删掉 TextDecoder 的 stream:true 仍会全绿。
 */
function byteOffsetInside(text, needle, offsetInNeedle) {
  const charIndex = text.indexOf(needle);
  assert.ok(charIndex >= 0, `测试夹具缺少目标字符 ${needle}`);
  const charBytes = enc(needle);
  assert.ok(charBytes.length > 1, `切点目标 ${needle} 必须是多字节字符`);
  const inside = offsetInNeedle === undefined ? 1 : offsetInNeedle;
  assert.ok(inside > 0 && inside < charBytes.length, '切点必须严格落在字符编码内部');
  return enc(text.slice(0, charIndex)).length + inside;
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

test('多字节字符跨 chunk 切在 UTF-8 内部：整批接口在 end() flush 后完整解码', () => {
  // 回归变异：切在「世」(3 字节) 内部，且最后一行不带换行、只能由 end() 冲刷。
  // - 删掉 TextDecoder 的 stream:true → 半个字符被替换成 U+FFFD，输出不等于「世界」
  // - 删掉 end() 的尾行/解码 flush → 未以换行结尾的最后一行不会被处理，输出为空
  const full = 'data: {"choices":[{"delta":{"content":"世界"}}]}';
  const bytes = enc(full);
  const cut = byteOffsetInside(full, '世', 1);
  assert.ok(bytes[cut] >= 0x80 && bytes[cut] <= 0xbf, '切点后首字节必须是 UTF-8 续字节（切在多字节字符内部）');
  const out = parseSSEContent([bytes.slice(0, cut), bytes.slice(cut)]);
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

// ==================== 增量接口：逐片解析并回调增量 ====================

/** 收集增量回调，返回 { deltas, parser } */
function collect() {
  const deltas = [];
  const parser = createSSEParser({ onDelta: (d) => deltas.push(d) });
  return { deltas, parser };
}

test('增量接口：同一 chunk 内的多个事件逐个回调增量', () => {
  const { deltas, parser } = collect();
  parser.push(chunk([
    { choices: [{ delta: { content: '你' } }] },
    { choices: [{ delta: { content: '好' } }] }
  ]));
  assert.deepStrictEqual(deltas, ['你', '好']);
  assert.strictEqual(parser.text(), '你好');
});

test('增量接口：多字节字符跨 chunk 切在 UTF-8 内部不产出替换字符', () => {
  // 回归变异：切点落在「世」的 3 字节编码内部；去掉 stream:true 时首片会吐出 U+FFFD
  const full = 'data: {"choices":[{"delta":{"content":"世界"}}]}\n';
  const bytes = enc(full);
  const cut = byteOffsetInside(full, '世', 1);
  const { deltas, parser } = collect();
  parser.push(bytes.slice(0, cut));
  assert.deepStrictEqual(deltas, [], '半个多字节字符必须先缓冲，不得提前回调');
  assert.strictEqual(parser.text(), '', '缓冲中的半个字符不得进入累积文本');
  parser.push(bytes.slice(cut));
  parser.end();
  assert.deepStrictEqual(deltas, ['世界']);
  assert.strictEqual(parser.text(), '世界');
});

test('增量接口：未完成的行被缓冲到下一个 chunk（无换行不回调）', () => {
  const body = 'data: {"choices":[{"delta":{"content":"完整"}}]}\n';
  const cut = body.indexOf('\n'); // 切在行尾换行之前
  const { deltas, parser } = collect();
  parser.push(enc(body.substring(0, cut)));
  assert.deepStrictEqual(deltas, [], '没有换行时该行仍不完整，不得回调');
  parser.push(enc(body.substring(cut)));
  assert.deepStrictEqual(deltas, ['完整']);
});

test('增量接口：结尾无换行的最后一行在 end() 时被处理', () => {
  const { deltas, parser } = collect();
  parser.push(enc('data: {"choices":[{"delta":{"content":"收尾"}}]}'));
  assert.deepStrictEqual(deltas, []);
  assert.strictEqual(parser.end(), '收尾');
  assert.deepStrictEqual(deltas, ['收尾']);
});

test('增量接口：[DONE] 后停止，后续 push 不再回调', () => {
  const { deltas, parser } = collect();
  parser.push(chunk([
    { choices: [{ delta: { content: 'a' } }] },
    { choices: [{ delta: { content: 'b' } }] }
  ]));
  parser.push(enc('data: [DONE]\n'));
  parser.push(chunk([{ choices: [{ delta: { content: 'c' } }] }]));
  parser.end();
  assert.deepStrictEqual(deltas, ['a', 'b']);
  assert.strictEqual(parser.text(), 'ab');
  assert.strictEqual(parser.isStopped(), true);
});

test('增量接口：reasoning_content 与空 content 不产生增量', () => {
  const { deltas, parser } = collect();
  parser.push(chunk([
    { choices: [{ delta: { reasoning_content: '思考' } }] },
    { choices: [{ delta: { content: '' } }] },
    { choices: [{ delta: { content: '译文' } }] }
  ]));
  assert.deepStrictEqual(deltas, ['译文']);
});

// ==================== 推理增量接口：区分推理与正文（推理不参与累积） ====================

/** 同时收集推理与正文增量 */
function collectBoth() {
  const reasoning = [];
  const deltas = [];
  const parser = createSSEParser({
    onDelta: (d) => deltas.push(d),
    onReasoning: (r) => reasoning.push(r)
  });
  return { reasoning, deltas, parser };
}

test('推理增量：reasoning_content 走 onReasoning，正文走 onDelta，两者互不污染', () => {
  const { reasoning, deltas, parser } = collectBoth();
  parser.push(chunk([
    { choices: [{ delta: { reasoning_content: '先想' } }] },
    { choices: [{ delta: { reasoning_content: '再想' } }] },
    { choices: [{ delta: { content: '译文' } }] }
  ]));
  assert.deepStrictEqual(reasoning, ['先想', '再想'], '推理增量必须逐片回调（用于驱动思考计时）');
  assert.deepStrictEqual(deltas, ['译文']);
  assert.strictEqual(parser.text(), '译文', '推理内容不得进入累积文本');
});

test('推理增量：兼容 reasoning 字段（部分网关的写法）', () => {
  const { reasoning, parser } = collectBoth();
  parser.push(chunk([{ choices: [{ delta: { reasoning: '推理' } }] }]));
  assert.deepStrictEqual(reasoning, ['推理']);
  assert.strictEqual(parser.text(), '');
});

test('推理增量：跨 chunk 切断多字节字符（emoji 编码内部）时不产出乱码', () => {
  // 回归变异：切在 4 字节 emoji「🧠」内部；去掉 stream:true 时 onReasoning 会收到 U+FFFD
  const full = 'data: {"choices":[{"delta":{"reasoning_content":"🧠思考"}}]}\n';
  const bytes = enc(full);
  const cut = byteOffsetInside(full, '🧠', 2);
  assert.ok(bytes[cut] >= 0x80 && bytes[cut] <= 0xbf, '切点后首字节必须是 UTF-8 续字节（切在 emoji 内部）');
  const { reasoning, deltas, parser } = collectBoth();
  parser.push(bytes.slice(0, cut));
  assert.deepStrictEqual(reasoning, [], '半个 emoji 必须先缓冲，不得提前回调');
  parser.push(bytes.slice(cut));
  parser.end();
  assert.deepStrictEqual(reasoning, ['🧠思考']);
  assert.deepStrictEqual(deltas, []);
  assert.strictEqual(parser.text(), '');
});

test('推理增量：未传 onReasoning 的调用方行为不变（不抛错，仍只累积正文）', () => {
  const parser = createSSEParser({ onDelta: () => {} });
  parser.push(chunk([
    { choices: [{ delta: { reasoning_content: '思考' } }] },
    { choices: [{ delta: { content: '译文' } }] }
  ]));
  assert.strictEqual(parser.text(), '译文');
});
