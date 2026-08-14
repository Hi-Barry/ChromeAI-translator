/**
 * HTTP 深模块测试 — request seam：注入内存 mock fetch，覆盖错误归一/超时/重试/流式提前停止
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { request } = require('../http-request.js');

function encode(str) {
  return new TextEncoder().encode(str);
}

/** 构造最小 Response 形状（兼容 fetch 的 ok/status/statusText/json/text/body.getReader） */
function mockResponse({ status = 200, statusText = 'OK', body = '', jsonBody } = {}) {
  const reader = (function () {
    let called = false;
    return {
      read: async function () {
        if (called) return { done: true, value: undefined };
        called = true;
        return { done: false, value: encode(body) };
      },
      cancel: async function () {}
    };
  })();
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async function () {
      return jsonBody !== undefined ? jsonBody : JSON.parse(body);
    },
    text: async function () { return body; },
    body: { getReader: function () { return reader; } }
  };
}

function fetchWith(handler) {
  const calls = [];
  const fn = async function (url, init) {
    calls.push({ url, init });
    return handler(calls.length - 1, url, init);
  };
  fn.calls = calls;
  return fn;
}

// ==================== 非流式 ====================

test('非流式：200 返回解析后的 JSON 作为 content', async () => {
  const fetch = fetchWith(() => mockResponse({ body: JSON.stringify({ choices: [{ message: { content: '你好' } }] }) }));
  const result = await request('https://api.example.com/v1/chat/completions', { Authorization: 'Bearer k' }, { model: 'm' }, { fetch });
  assert.equal(result.content.choices[0].message.content, '你好');
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(fetch.calls[0].init.body), { model: 'm' });
  assert.equal(fetch.calls[0].init.headers.Authorization, 'Bearer k');
});

test('非流式：4xx 带 error.error.message → http 错误，message 提取自错误体', async () => {
  const fetch = fetchWith(() => mockResponse({
    status: 400,
    statusText: 'Bad Request',
    body: JSON.stringify({ error: { message: '模型不存在', code: 'model_not_found' } })
  }));
  await assert.rejects(
    request('u', {}, {}, { fetch }),
    (err) => {
      assert.equal(err.name, 'RequestError');
      assert.equal(err.type, 'http');
      assert.equal(err.status, 400);
      assert.equal(err.message, '模型不存在');
      return true;
    }
  );
});

test('非流式：5xx 无错误体 → message 回落 HTTP status', async () => {
  const fetch = fetchWith(() => mockResponse({ status: 500, statusText: 'Internal Server Error' }));
  await assert.rejects(
    request('u', {}, {}, { fetch }),
    (err) => err.type === 'http' && err.message === 'HTTP 500: Internal Server Error'
  );
});

test('非流式：错误体 JSON 解析失败 → 截断原始文本', async () => {
  const fetch = fetchWith(() => mockResponse({ status: 502, statusText: 'Bad Gateway', body: '<html>oops</html>' }));
  await assert.rejects(
    request('u', {}, {}, { fetch }),
    (err) => err.type === 'http' && err.message === '<html>oops</html>'
  );
});

test('非流式：200 但响应体非法 JSON → parse 错误', async () => {
  const fetch = fetchWith(() => mockResponse({ body: 'not json at all' }));
  await assert.rejects(
    request('u', {}, {}, { fetch }),
    (err) => err.type === 'parse'
  );
});

test('GET 请求（无 body）可用 method 选项指定', async () => {
  const fetch = fetchWith(() => mockResponse({ body: JSON.stringify({ data: [] }) }));
  const result = await request('https://api.example.com/v1/models', { Authorization: 'Bearer k' }, undefined, { method: 'GET', fetch });
  assert.ok(Array.isArray(result.content.data));
  assert.equal(fetch.calls[0].init.method, 'GET');
});

test('网络错误：重试 retries 次后抛出 network 错误', async () => {
  let attempt = 0;
  const fetch = fetchWith(() => {
    attempt++;
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(
    request('u', {}, {}, { retries: 2, retryDelay: 0, fetch }),
    (err) => err.type === 'network'
  );
  assert.equal(attempt, 3);
});

test('4xx 不重试：只请求一次', async () => {
  let attempt = 0;
  const fetch = fetchWith(() => {
    attempt++;
    return mockResponse({ status: 429, statusText: 'Too Many Requests' });
  });
  await assert.rejects(
    request('u', {}, {}, { retries: 2, retryDelay: 0, fetch }),
    (err) => err.type === 'http'
  );
  assert.equal(attempt, 1);
});

test('超时：AbortError 归一为 timeout 错误，不重试', async () => {
  let attempt = 0;
  const fetch = fetchWith((i, url, init) => {
    attempt++;
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const e = new Error('The operation was aborted.');
        e.name = 'AbortError';
        reject(e);
      });
    });
  });
  await assert.rejects(
    request('u', {}, {}, { timeout: 5, retries: 2, fetch }),
    (err) => err.type === 'timeout'
  );
  assert.equal(attempt, 1);
});

test('解析后的请求携带 signal（AbortController）', async () => {
  const fetch = fetchWith(() => mockResponse({ body: '{}' }));
  await request('u', {}, {}, { timeout: 1000, fetch });
  assert.ok(fetch.calls[0].init.signal instanceof AbortController
    ? false
    : (fetch.calls[0].init.signal && fetch.calls[0].init.signal.aborted === false));
});

// ==================== 流式 ====================

const STREAM_BODY = [
  'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
  'data: {"choices":[{"delta":{"content":""}}]}\n\n',
  'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n\n',
  'data: [DONE]\n\n'
].join('');

test('流式：收集 chunks、[DONE] 提前停止、过滤 reasoning_content、返回累积文本', async () => {
  const fetch = fetchWith(() => mockResponse({ body: STREAM_BODY }));
  const result = await request('u', {}, { model: 'm' }, { stream: true, fetch });
  assert.equal(result.content, '你好');
  assert.equal(fetch.calls.length, 1);
});

test('流式：无 [DONE] 也能读到末尾（flush 兜底）', async () => {
  const body = 'data: {"choices":[{"delta":{"content":"完整"}}]}\n\n';
  const fetch = fetchWith(() => mockResponse({ body }));
  const result = await request('u', {}, {}, { stream: true, fetch });
  assert.equal(result.content, '完整');
});

test('流式：非 2xx 同样归一为 http 错误', async () => {
  const fetch = fetchWith(() => mockResponse({
    status: 401,
    statusText: 'Unauthorized',
    body: JSON.stringify({ error: { message: '密钥无效' } })
  }));
  await assert.rejects(
    request('u', {}, {}, { stream: true, fetch }),
    (err) => err.type === 'http' && err.message === '密钥无效'
  );
});
