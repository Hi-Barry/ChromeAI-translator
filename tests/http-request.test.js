/**
 * HTTP 深模块测试 — request seam：注入内存 mock fetch，覆盖错误归一/超时/重试/流式提前停止
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { request } = require('../http-request.js');

function encode(str) {
  return new TextEncoder().encode(str);
}

/** 构造最小 Response 形状（兼容 fetch 的 ok/status/statusText/json/text/body.getReader/headers.get）
 *  - body 为字符串时单 chunk 返回；为 Uint8Array[] 时按序分批返回（测试跨 chunk 场景）
 *  - 模拟真实 fetch 的 bodyUsed 语义：text() 后 getReader() 抛 TypeError
 */
function mockResponse({ status = 200, statusText = 'OK', body = '', jsonBody, headers = {} } = {}) {
  const chunks = Array.isArray(body) ? body : [encode(body)];
  let bodyUsed = false;
  let readIndex = 0;
  const reader = {
    read: async function () {
      if (bodyUsed) throw new TypeError('Already read');
      if (readIndex >= chunks.length) return { done: true, value: undefined };
      return { done: false, value: chunks[readIndex++] };
    },
    cancel: async function () {}
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: { get: (name) => (name in headers ? headers[name] : null) },
    json: async function () {
      if (bodyUsed) throw new TypeError('Already read');
      return jsonBody !== undefined ? jsonBody : JSON.parse(readerBodyToString());
    },
    text: async function () {
      if (bodyUsed) throw new TypeError('Already read');
      bodyUsed = true;
      let s = '';
      for (let i = 0; i < chunks.length; i++) s += new TextDecoder().decode(chunks[i]);
      return s;
    },
    body: { getReader: function () { return reader; } }
  };
  function readerBodyToString() {
    let s = '';
    for (let i = 0; i < chunks.length; i++) s += new TextDecoder().decode(chunks[i]);
    return s;
  }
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
    return mockResponse({ status: 400, statusText: 'Bad Request' });
  });
  await assert.rejects(
    request('u', {}, {}, { retries: 2, retryDelay: 0, fetch }),
    (err) => err.type === 'http'
  );
  assert.equal(attempt, 1);
});

// ==================== 429 限流重试 ====================

test('429 + Retry-After 头：重试后成功', async () => {
  let attempt = 0;
  const fetch = fetchWith((i) => {
    attempt++;
    if (attempt === 1) {
      return mockResponse({ status: 429, statusText: 'Too Many Requests', headers: { 'retry-after': '0' } });
    }
    return mockResponse({ body: JSON.stringify({ choices: [{ message: { content: '成功' } }] }) });
  });
  const result = await request('u', {}, {}, { retryDelay: 0, fetch });
  assert.equal(result.content.choices[0].message.content, '成功');
  assert.equal(attempt, 2);
});

test('429 无 Retry-After 头：指数退避重试（默认 2 次）后成功', async () => {
  let attempt = 0;
  const fetch = fetchWith((i) => {
    attempt++;
    if (attempt <= 2) {
      return mockResponse({ status: 429, statusText: 'Too Many Requests' });
    }
    return mockResponse({ body: JSON.stringify({ choices: [{ message: { content: '成功' } }] }) });
  });
  const result = await request('u', {}, {}, { retryDelay: 0, fetch });
  assert.equal(result.content.choices[0].message.content, '成功');
  assert.equal(attempt, 3);
});

test('429 重试用尽：抛 http 429 错误', async () => {
  let attempt = 0;
  const fetch = fetchWith(() => {
    attempt++;
    return mockResponse({ status: 429, statusText: 'Too Many Requests' });
  });
  await assert.rejects(
    request('u', {}, {}, { rateLimitRetries: 1, retryDelay: 0, fetch }),
    (err) => err.type === 'http' && err.status === 429
  );
  assert.equal(attempt, 2);
});

test('rateLimitRetries: 0 时 429 不重试', async () => {
  let attempt = 0;
  const fetch = fetchWith(() => {
    attempt++;
    return mockResponse({ status: 429, statusText: 'Too Many Requests' });
  });
  await assert.rejects(
    request('u', {}, {}, { rateLimitRetries: 0, fetch }),
    (err) => err.type === 'http' && err.status === 429
  );
  assert.equal(attempt, 1);
});

test('重试日志默认静默；注入 logger 时只输出安全摘要（不含密钥/请求体/用户文本）', async () => {
  const originalLog = console.log;
  const consoleCalls = [];
  console.log = (...args) => consoleCalls.push(args);
  try {
    let calls = 0;
    await assert.rejects(
      request('https://api.example.com/v1/chat/completions',
        { Authorization: 'Bearer sk-secret' },
        { messages: [{ role: 'user', content: '用户私密原文' }] },
        {
          retries: 1,
          retryDelay: 0,
          fetch: async () => { calls++; throw new TypeError('Failed to fetch'); }
        }),
      (err) => err.type === 'network'
    );
    assert.equal(calls, 2);
    assert.deepEqual(consoleCalls, [], '默认不得把重试日志直接写进控制台');
  } finally {
    console.log = originalLog;
  }

  const logs = [];
  await assert.rejects(
    request('https://api.example.com/v1/chat/completions',
      { Authorization: 'Bearer sk-secret' },
      { messages: [{ role: 'user', content: '用户私密原文' }] },
      {
        retries: 1,
        retryDelay: 0,
        logger: (...args) => logs.push(args),
        fetch: async () => { throw new TypeError('Failed to fetch'); }
      }),
    (err) => err.type === 'network'
  );
  assert.equal(logs.length, 1, '发生一次重试应经注入 logger 记录一次');
  const serialized = JSON.stringify(logs);
  assert.ok(!serialized.includes('sk-secret'), '日志不得包含密钥/请求头');
  assert.ok(!serialized.includes('用户私密原文'), '日志不得包含用户文本/请求体');
  assert.ok(serialized.includes('1'), '安全摘要应包含重试次数');
});

test('429 与网络错误混合：各自按独立计数重试', async () => {
  let attempt = 0;
  const fetch = fetchWith((i) => {
    attempt++;
    if (attempt === 1) throw new TypeError('Failed to fetch');
    if (attempt === 2) return mockResponse({ status: 429, statusText: 'Too Many Requests' });
    return mockResponse({ body: JSON.stringify({ ok: true }) });
  });
  const result = await request('u', {}, {}, { retries: 1, retryDelay: 0, fetch });
  assert.equal(result.content.ok, true);
  assert.equal(attempt, 3);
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

test('解析后的请求携带可用的 AbortSignal', async () => {
  const fetch = fetchWith(() => mockResponse({ body: '{}' }));
  await request('u', {}, {}, { timeout: 1000, fetch });
  const signal = fetch.calls[0].init.signal;
  assert.ok(signal instanceof AbortSignal, 'signal 必须是 AbortSignal');
  assert.equal(signal.aborted, false, '请求进行中不应已 abort');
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

test('流式：[DONE] 跨 chunk 边界被切断时仍提前停止（尾部缓冲检测）', async () => {
  // chunk1 尾部含 'data: [DO'（被切断），chunk2 补 'NE]\n\n'
  const full = STREAM_BODY;
  const cut = full.indexOf('data: [DONE]');
  const part1 = full.substring(0, cut);
  const part2 = full.substring(cut);
  const fetch = fetchWith(() => mockResponse({ body: [encode(part1), encode(part2)] }));
  const result = await request('u', {}, {}, { stream: true, fetch });
  assert.equal(result.content, '你好');
});

test('流式：body 已被消费（text 先行）时 getReader 抛错 → 归为 network 错误（不静默挂死）', async () => {
  const response = mockResponse({ body: STREAM_BODY });
  await response.text(); // 模拟调用方先消费 body
  const fetch = fetchWith(() => response);
  await assert.rejects(
    request('u', {}, {}, { stream: true, fetch }),
    (err) => err.type === 'network'
  );
});

test('重试超时保护：第 1 次网络错误后，第 2 次尝试的超时仍生效', async () => {
  let attempt = 0;
  const fetch = fetchWith((i, url, init) => {
    attempt++;
    if (attempt === 1) throw new TypeError('Failed to fetch');
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const e = new Error('The operation was aborted.');
        e.name = 'AbortError';
        reject(e);
      });
    });
  });
  await assert.rejects(
    request('u', {}, {}, { timeout: 10, retries: 2, retryDelay: 0, fetch }),
    (err) => err.type === 'timeout'
  );
  assert.equal(attempt, 2);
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

// ==================== 流式请求收到非流式 JSON 时的回退 ====================

test('stream: true 但服务端返回普通 JSON：以 format=json 回退普通响应体', async () => {
  const payload = { choices: [{ message: { content: '回退译文' } }] };
  const fetch = {
    calls: [],
    impl: async function () {
      return mockResponse({ body: JSON.stringify(payload) });
    }
  };
  const r = await request('https://api.example.com/v1/chat/completions', {}, { model: 'm' }, {
    stream: true,
    fetch: function (url, init) { fetch.calls.push({ url, init }); return fetch.impl(url, init); }
  });
  assert.equal(r.format, 'json');
  assert.equal(r.content.choices[0].message.content, '回退译文');
});

test('stream: true 且服务端返回 SSE：仍返回累积字符串', async () => {
  const body =
    'data: {"choices":[{"delta":{"content":"流"}}]}\n' +
    'data:{"choices":[{"delta":{"content":"式"}}]}\n' +
    'data:[DONE]\n';
  const r = await request('https://api.example.com/v1/chat/completions', {}, { model: 'm' }, {
    stream: true,
    fetch: async function () { return mockResponse({ body }); }
  });
  assert.equal(r.format, 'sse');
  assert.equal(r.content, '流式');
});

// ==================== 增量出口（onDelta）：保留整串契约 ====================

test('流式 + onDelta：按 SSE 事件逐片回调已解析增量，返回值仍是完整整串', async () => {
  const deltas = [];
  const fetch = fetchWith(() => mockResponse({ body: STREAM_BODY }));
  const r = await request('u', {}, {}, {
    stream: true,
    onDelta: (d) => deltas.push(d),
    fetch
  });
  assert.deepEqual(deltas, ['你', '好'], '每次 delta.content 回调一次，reasoning/空增量不回调');
  assert.equal(r.content, '你好');
  assert.equal(r.format, 'sse');
});

test('流式 + onDelta：增量在请求完成之前送达（次序早于 resolve）', async () => {
  const events = [];
  const fetch = fetchWith(() => mockResponse({ body: STREAM_BODY }));
  await request('u', {}, {}, {
    stream: true,
    onDelta: (d) => events.push('delta:' + d),
    fetch
  });
  events.push('done');
  assert.deepEqual(events, ['delta:你', 'delta:好', 'done']);
});

test('流式 + onDelta：多字节字符跨 chunk 时增量无乱码', async () => {
  const full = STREAM_BODY;
  const cut = full.indexOf('[DONE]') - 4; // 切在某个中文/字符边界附近
  const deltas = [];
  const fetch = fetchWith(() => mockResponse({ body: [encode(full.substring(0, cut)), encode(full.substring(cut))] }));
  const r = await request('u', {}, {}, { stream: true, onDelta: (d) => deltas.push(d), fetch });
  assert.equal(deltas.join(''), '你好');
  assert.equal(r.content, '你好');
});

test('流式 + onDelta：[DONE] 之后的内容不再回调', async () => {
  const body =
    'data: {"choices":[{"delta":{"content":"a"}}]}\n' +
    'data: [DONE]\n' +
    'data: {"choices":[{"delta":{"content":"不该出现"}}]}\n';
  const deltas = [];
  const fetch = fetchWith(() => mockResponse({ body }));
  const r = await request('u', {}, {}, { stream: true, onDelta: (d) => deltas.push(d), fetch });
  assert.deepEqual(deltas, ['a']);
  assert.equal(r.content, 'a');
});

test('stream: true 但网关返回普通 JSON：不回调增量（整段由上层降级为全量增量）', async () => {
  const deltas = [];
  const payload = { choices: [{ message: { content: '回退译文' } }] };
  const fetch = fetchWith(() => mockResponse({ body: JSON.stringify(payload) }));
  const r = await request('u', {}, {}, { stream: true, onDelta: (d) => deltas.push(d), fetch });
  assert.deepEqual(deltas, []);
  assert.equal(r.format, 'json');
  assert.equal(r.content.choices[0].message.content, '回退译文');
});

// ==================== 失败路径：真实原因保留 + 429 策略 ====================

test('未重试的网络错误保留真实 message（不再固定为“网络请求失败”）', async () => {
  const err = await request('https://api.example.com/v1/chat/completions', {}, {}, {
    retries: 0,
    fetch: async function () { throw new TypeError('getaddrinfo ENOTFOUND api.example.com'); }
  }).then(() => null).catch((e) => e);
  assert.ok(err, '必须抛错');
  assert.equal(err.type, 'network');
  assert.match(err.message, /ENOTFOUND/);
});

test('重试耗尽后仍保留最后一次的真实 message', async () => {
  let calls = 0;
  const err = await request('https://api.example.com/v1/chat/completions', {}, {}, {
    retries: 1,
    retryDelay: 0,
    fetch: async function () { calls++; throw new TypeError('connect ECONNREFUSED 127.0.0.1:9'); }
  }).then(() => null).catch((e) => e);
  assert.equal(calls, 2);
  assert.match(err.message, /ECONNREFUSED/);
});

test('rateLimitRetries: 0 时 429 只请求一次', async () => {
  let calls = 0;
  const err = await request('https://api.example.com/v1/chat/completions', {}, {}, {
    rateLimitRetries: 0,
    fetch: async function () {
      calls++;
      return mockResponse({ status: 429, statusText: 'Too Many Requests', body: '{"error":{"message":"rate limited"}}' });
    }
  }).then(() => null).catch((e) => e);
  assert.equal(calls, 1, '图片翻译路径不应重试 429');
  assert.equal(err.type, 'http');
  assert.equal(err.status, 429);
});

test('HTTP 错误保留 status 供上层按状态码归一化', async () => {
  const err = await request('https://api.example.com/v1/chat/completions', {}, {}, {
    fetch: async function () {
      return mockResponse({ status: 401, statusText: 'Unauthorized', body: '{"error":{"message":"Incorrect API key provided"}}' });
    }
  }).then(() => null).catch((e) => e);
  assert.equal(err.status, 401);
  assert.match(err.message, /Incorrect API key/);
});

// ==================== 部分内容：中途超时/断网时带出已累积文本 ====================

/** 可控 SSE 响应：先吐两片正文，然后在第 3 次 read 时按 mode 失败
 *  - 'hang'   ：挂起直到传入的 AbortSignal 中止（复现真实 fetch 在 abort 时的 AbortError）
 *  - 'network'：直接抛连接类错误
 */
function stallingStream(mode, signal, onHang) {
  const chunks = [
    encode('data: {"choices":[{"delta":{"content":"半截"}}]}\n'),
    encode('data: {"choices":[{"delta":{"content":"译文"}}]}\n'),
  ];
  let index = 0;
  const reader = {
    read: function () {
      if (index < chunks.length) return Promise.resolve({ done: false, value: chunks[index++] });
      if (mode === 'network') return Promise.reject(new TypeError('network error'));
      return new Promise((resolve, reject) => {
        if (signal) {
          signal.addEventListener('abort', () => {
            const e = new Error('The user aborted a request.');
            e.name = 'AbortError';
            reject(e);
          }, { once: true });
        }
        if (typeof onHang === 'function') onHang();
      });
    },
    cancel: async function () {}
  };
  return { ok: true, status: 200, statusText: 'OK', headers: { get: () => null }, body: { getReader: () => reader } };
}

/** 可控调度器：0ms 等待（重试退避）在微任务执行，超时定时器挂起由测试显式触发 */
function createManualTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      if (ms === 0) {
        Promise.resolve().then(fn);
        return 0;
      }
      const id = nextId++;
      pending.set(id, fn);
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
    pendingCount() { return pending.size; },
    fireAll() {
      const callbacks = Array.from(pending.values());
      pending.clear();
      callbacks.forEach((fn) => fn());
    }
  };
}

test('流式超时（可控调度）：type=timeout、保留 partial、fetch 仅调用一次', async () => {
  const deltas = [];
  const timers = createManualTimers();
  let calls = 0;
  let markHang;
  const hangReached = new Promise((resolve) => { markHang = resolve; });
  const promise = request('u', {}, {}, {
    stream: true,
    timeout: 50,
    retries: 2,
    retryDelay: 0,
    timers,
    onDelta: (d) => deltas.push(d),
    fetch: async (url, init) => {
      calls++;
      if (calls > 1) throw new TypeError('retry must not happen after partial');
      return stallingStream('hang', init.signal, markHang);
    }
  }).then(() => null).catch((e) => e);

  await hangReached;
  assert.deepEqual(deltas, ['半截', '译文'], '超时前已推送增量');
  assert.equal(calls, 1, '超时前只请求一次');
  assert.equal(timers.pendingCount(), 1, '应有一个挂起的超时定时器');
  timers.fireAll();

  const err = await promise;
  assert.ok(err, '必须抛错');
  assert.equal(err.type, 'timeout');
  assert.equal(err.partial, '半截译文', '错误对象必须带出已累积文本');
  assert.equal(calls, 1, '已收到 partial 后超时不得重试');
  assert.deepEqual(deltas, ['半截', '译文'], '已推送的增量不会被撤回');
});

test('外部中止信号：中止请求 → type=aborted、带部分内容、不重试', async () => {
  const controller = new AbortController();
  let calls = 0;
  const promise = request('u', {}, {}, {
    stream: true,
    timeout: 30000,
    retries: 2,
    retryDelay: 0,
    signal: controller.signal,
    fetch: async (url, init) => { calls++; return stallingStream('hang', init.signal); }
  }).then(() => null).catch((e) => e);

  await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  const err = await promise;
  assert.ok(err, '必须抛错');
  assert.equal(err.type, 'aborted', '外部中止必须与超时区分（上层据此静默处理）');
  assert.equal(err.partial, '半截译文');
  assert.equal(calls, 1, '中止后不得重试');
});

test('外部中止：请求尚未返回时中止 → type=aborted，无部分内容', async () => {
  const controller = new AbortController();
  const promise = request('u', {}, {}, {
    retries: 2,
    retryDelay: 0,
    signal: controller.signal,
    fetch: async (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
    })
  }).then(() => null).catch((e) => e);
  setTimeout(() => controller.abort(), 10);
  const err = await promise;
  assert.equal(err.type, 'aborted');
  assert.equal(err.partial, '');
});

test('流式中途网络断流：带部分内容，且不重试（重试会重复推送增量）', async () => {
  let calls = 0;
  const deltas = [];
  const err = await request('u', {}, {}, {
    stream: true,
    retries: 2,
    retryDelay: 0,
    onDelta: (d) => deltas.push(d),
    fetch: async () => { calls++; return stallingStream('network'); }
  }).then(() => null).catch((e) => e);
  assert.equal(err.type, 'network');
  assert.equal(err.partial, '半截译文');
  assert.equal(calls, 1, '已收到部分内容时不得重试');
  assert.deepEqual(deltas, ['半截', '译文'], '不得重复推送增量');
});

test('未收到任何内容时的网络错误仍按 retries 重试（行为不变）', async () => {
  let calls = 0;
  const err = await request('u', {}, {}, {
    stream: true,
    retries: 2,
    retryDelay: 0,
    fetch: async () => {
      calls++;
      return { ok: true, status: 200, statusText: 'OK', headers: { get: () => null },
        body: { getReader: () => ({ read: () => Promise.reject(new TypeError('Failed to fetch')), cancel: async () => {} }) } };
    }
  }).then(() => null).catch((e) => e);
  assert.equal(calls, 3);
  assert.equal(err.type, 'network');
  assert.equal(err.partial, '');
});

test('推理增量出口：onReasoning 收到推理分片，不混入 content/onDelta', async () => {
  const body =
    'data: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n' +
    'data: {"choices":[{"delta":{"content":"译"}}]}\n';
  const reasoning = [];
  const deltas = [];
  const r = await request('u', {}, {}, {
    stream: true,
    onDelta: (d) => deltas.push(d),
    onReasoning: (t) => reasoning.push(t),
    fetch: async () => mockResponse({ body })
  });
  assert.deepEqual(reasoning, ['想']);
 assert.deepEqual(deltas, ['译']);
 assert.equal(r.content, '译');
});

test('外部中止：发生在重试等待期间 → 不再发下一次请求，直接以 aborted 结束', async () => {
  const controller = new AbortController();
  let calls = 0;
  const promise = request('u', {}, {}, {
    retries: 2,
    retryDelay: 60,
    signal: controller.signal,
    fetch: async () => {
      calls++;
      throw new TypeError('Failed to fetch');
    }
  }).then(() => null).catch((e) => e);
  // 第一次失败后进入退避等待；等待期间用户关掉弹窗 → 不得再发第二次请求
  setTimeout(() => controller.abort(), 15);
  const err = await promise;
  assert.ok(err, '必须抛错');
  assert.equal(err.type, 'aborted');
  assert.equal(calls, 1, '中止后不得在退避结束时重发');
});
