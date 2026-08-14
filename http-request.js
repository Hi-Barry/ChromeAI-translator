/**
 * HTTP 深模块 — 翻译管道唯一的远程请求出口（request seam）
 *
 * interface: request(url, headers, body, opts) → Promise<{ content }>
 *   - url：完整请求 URL
 *   - headers：请求头对象
 *   - body：请求体对象（JSON 序列化；调用方自行决定是否含 stream 字段）
 *   - opts：
 *     - method：HTTP 方法（默认 'POST'；GET 时 body 忽略）
 *     - timeout：超时毫秒（默认 30000）
 *     - retries：网络错误重试次数（默认 0，第 N 次重试等待 N * retryDelay）
 *     - retryDelay：重试退避基数毫秒（默认 1000）
 *     - stream：SSE 流式模式（默认 false）
 *     - fetch：可注入的 fetch 实现（默认 globalThis.fetch）— request seam 的测试适配器
 *   - 返回：
 *     - 非流式：{ content }，content 为解析后的 JSON 响应体
 *     - 流式：{ content }，content 为 SSE 累积文本（忽略 reasoning_content，[DONE] 提前停止）
 *
 * 错误类型化（name = 'RequestError'，message 向后兼容可直接展示）：
 *   - type 'http'：响应非 2xx（status 含状态码，message 提取自错误体或回落 statusText）
 *   - type 'network'：fetch 抛出的连接类错误（唯一可重试类型）
 *   - type 'timeout'：超时中止（AbortError 归一，不重试）
 *   - type 'parse'：响应体 JSON 解析失败（不重试）
 *
 * 双模式加载：浏览器 importScripts（top-level var 全局），node require（module.exports）。
 * 无 top-level chrome/DOM 依赖。
 */

function RequestError(message, fields) {
  var err = new Error(message);
  err.name = 'RequestError';
  if (fields) {
    for (var key in fields) {
      err[key] = fields[key];
    }
  }
  return err;
}

function defaultFetch() {
  return (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function')
    ? globalThis.fetch
    : null;
}

// 依赖 sse-parser 的 parseSSEContent：浏览器走 importScripts 全局（加载顺序 sse-parser 在前），node 直接 require
var parseSSEContent;
if (typeof module !== 'undefined' && module.exports) {
  parseSSEContent = require('./sse-parser.js').parseSSEContent;
} else {
  parseSSEContent = globalThis.parseSSEContent;
}

/** 归一非 2xx 响应：优先错误体 error.error.message / code / error.message，回落截断原始文本 */
function parseHttpError(status, statusText, bodyText) {
  var message = 'HTTP ' + status + ': ' + statusText;
  if (bodyText) {
    try {
      var data = JSON.parse(bodyText);
      if (data && data.error) {
        message = data.error.message || data.error.code || JSON.stringify(data.error);
      } else if (data && data.message) {
        message = data.message;
      }
    } catch (e) {
      message = bodyText.substring(0, 200);
    }
  }
  return RequestError(message, { type: 'http', status: status });
}

/** SSE 流式读取：收集 chunks，[DONE] 提前停止并主动取消读取（keep-alive 场景必需） */
async function readStream(response) {
  var reader = response.body.getReader();
  var decoder = new TextDecoder();
  var chunks = [];
  var streamDone = false;
  // 累积尾部解码文本检测 [DONE]：[DONE] 恰逢 chunk 边界被切断时逐 chunk 检测会漏，
  // 尾部 32 字节缓冲覆盖最长 'data: [DONE]\n\n'（14 字节）；漏检兜底由 parseSSEContent 完成
  var tail = '';

  while (true) {
    var result = await reader.read();
    if (result.done) break;
    chunks.push(result.value);
    tail = (tail + decoder.decode(result.value, { stream: true })).slice(-32);
    if (tail.includes('data: [DONE]')) {
      streamDone = true;
      break;
    }
  }

  if (streamDone) {
    try { await reader.cancel(); } catch (e) { /* 服务器已关流则忽略 */ }
  }

  return { content: parseSSEContent(chunks) };
}

async function request(url, headers, body, opts) {
  opts = opts || {};
  var timeout = opts.timeout || 30000;
  var retries = opts.retries || 0;
  var retryDelay = opts.retryDelay !== undefined ? opts.retryDelay : 1000;
  var fetchImpl = opts.fetch || defaultFetch();

  if (!fetchImpl) {
    throw RequestError('当前环境不支持 fetch', { type: 'network' });
  }

  var lastError = null;
  for (var attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      console.log('[AI Translator] Retry attempt ' + attempt + '/' + retries + ', waiting ' + (attempt * retryDelay) + 'ms...');
      await new Promise(function (resolve) { setTimeout(resolve, attempt * retryDelay); });
    }

    // 每次尝试新建 AbortController：网络错误重试后仍需超时保护
    var controller = new AbortController();
    var timeoutId = setTimeout(function () { controller.abort(); }, timeout);

    try {
      var response = await fetchImpl(url, {
        method: opts.method || 'POST',
        headers: headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });

      if (!response.ok) {
        // 读错误体解析（仅在错误时消费 body，不触碰流式路径）
        var errText = await response.text();
        clearTimeout(timeoutId);
        throw parseHttpError(response.status, response.statusText, errText);
      }

      if (opts.stream) {
        // 流式：直接读 body（text() 会消费 body 使 getReader 失效），
        // 超时覆盖整个流式读取期间：abort 后 reader.read() 抛 AbortError → 归一为 timeout 错误
        var streamResult = await readStream(response);
        clearTimeout(timeoutId);
        return streamResult;
      }

      var responseText = await response.text();

      var data;
      try {
        data = JSON.parse(responseText);
      } catch (e) {
        clearTimeout(timeoutId);
        throw RequestError('无法解析API响应: ' + responseText.substring(0, 100), { type: 'parse' });
      }

      clearTimeout(timeoutId);
      return { content: data };
    } catch (error) {
      clearTimeout(timeoutId);

      if (error.name === 'AbortError') {
        throw RequestError('请求超时（' + timeout + 'ms）', { type: 'timeout' });
      }
      if (error.name === 'RequestError') {
        throw error; // http / parse：结构化错误直接抛，不重试
      }

      lastError = error;
      // 仅网络类错误重试（重试前不抛，由循环决定是否再试）
    }
  }

  throw RequestError(lastError ? lastError.message : '网络请求失败', { type: 'network', cause: lastError });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { request: request, RequestError: RequestError };
}
