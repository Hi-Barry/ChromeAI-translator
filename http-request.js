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
 *     - rateLimitRetries：429 限流重试次数（默认 2，与网络重试独立计数）
 *     - retryDelay：重试退避基数毫秒（默认 1000；429 无 Retry-After 时按次数递增）
 *     - stream：SSE 流式模式（默认 false）
 *     - onDelta：增量回调（可选）。流式响应每解析出一个文本增量调用一次，
 *       参数为该片增量文本；请求返回值仍是完整累积字符串，未传 onDelta 的调用方行为不变。
 *       网关无视 stream 参数返回普通 JSON 时不触发（上层按"一个全量增量"降级）。
 *     - onReasoning：推理增量回调（可选）。delta.reasoning_content / delta.reasoning
 *       每片回调一次，**不参与累积**（推理原文不进结果，只用于驱动思考计时）。
 *     - signal：外部中止信号（可选 AbortSignal）。中止后：
 *         · 抛 type 'aborted' 的错误（与 timeout 区分，上层静默处理，不提示用户）
 *         · 携带已累积的部分内容（err.partial）
 *         · 不重试（重试会重复推送增量）
 *     - logger：可选日志函数（默认静默）。只输出安全摘要（重试次数/等待毫秒），
 *       不包含 URL、请求头、密钥、请求体或用户文本；调用方通常传 debugLog。
 *     - timers：可选调度器 { setTimeout, clearTimeout }（默认全局定时器），
 *       用于超时与重试等待；测试可注入可控时钟避免真实定时器竞态。
 *     - fetch：可注入的 fetch 实现（默认 globalThis.fetch）— request seam 的测试适配器
 *   - 返回：
 *     - 非流式：{ content }，content 为解析后的 JSON 响应体
 *     - 流式：{ content }，content 为 SSE 累积文本（忽略 reasoning_content，[DONE] 提前停止）
 *
 * 部分内容（err.partial）：
 *   流式中途超时/中止/断流时，已累积的译文文本随错误一并带出，UI 据此保留已渲染半截
 *   （不清屏重来）。一旦有部分内容就不再重试——重试会从头推增量，界面上出现重复文本。
 *
 * 重试语义：
 *   - 网络错误按 retries 重试
 *   - 429（限流）按 rateLimitRetries 重试：间隔优先取响应 Retry-After 头（秒），
 *     无头时按次数 * retryDelay 递增；两次等待均加 ±20% 抖动，防并发批量请求
 *     同步重试再次打满限流
 *
 * 错误类型化（name = 'RequestError'，message 向后兼容可直接展示）：
 *   - type 'http'：响应非 2xx（status 含状态码，message 提取自错误体或回落 statusText）
 *   - type 'network'：fetch 抛出的连接类错误（唯一可重试类型）
 *   - type 'timeout'：超时中止（AbortError 归一，不重试）
 *   - type 'aborted'：外部中止信号生效（不重试，上层静默）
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

// 依赖 sse-parser 的增量解析实现：浏览器走 importScripts 全局（加载顺序 sse-parser 在前），node 直接 require
var createSSEParser;
if (typeof module !== 'undefined' && module.exports) {
  createSSEParser = require('./sse-parser.js').createSSEParser;
} else {
  createSSEParser = globalThis.createSSEParser;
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

/** SSE 流式读取：收集 chunks，[DONE] 提前停止并主动取消读取（keep-alive 场景必需）
 *  返回 { content, format }：
 *   - format 'sse'  ：content 为 SSE 累积的译文文本
 *   - format 'json' ：网关未按请求流式返回，content 为普通响应体解析后的对象（解析失败则为原始文本）
 *  @param {object} [state] 可选出参：中途失败时把解析器挂到 state.parser，
 *         调用方据此取已累积文本（不使用错误对象的可写属性——DOMException 上不一定可写）
 */
async function readStream(response, opts, state) {
  var reader = response.body.getReader();
  var decoder = new TextDecoder();
  var streamDone = false;
  // 累积尾部解码文本检测 [DONE]：[DONE] 恰逢 chunk 边界被切断时逐 chunk 检测会漏，
  // 尾部 32 字节缓冲覆盖最长 'data: [DONE]\n\n'（14 字节）；漏检也不会污染内容
  // （增量解析器遇到 [DONE] 即停止产出），只是读取循环要等服务端关流才能结束
  var tail = '';
  var rawText = '';
  var isSse = false;
  // 增量出口：与整批接口共用同一个解析器实现（不另写一份 SSE 解析）
  var onDelta = opts && typeof opts.onDelta === 'function' ? opts.onDelta : null;
  var onReasoning = opts && typeof opts.onReasoning === 'function' ? opts.onReasoning : null;
  var parserHandlers = {};
  if (onDelta) parserHandlers.onDelta = onDelta;
  if (onReasoning) parserHandlers.onReasoning = onReasoning;
  var parser = createSSEParser(Object.keys(parserHandlers).length ? parserHandlers : undefined);
  if (state) state.parser = parser;

  while (true) {
    var result = await reader.read();
    if (result.done) break;
    var decoded = decoder.decode(result.value, { stream: true });
    parser.push(result.value);
    tail = (tail + decoded).slice(-32);
    // 确认是 SSE 前保留原始文本（用于非流式回退），确认后立即释放避免长流双份内存
    if (!isSse) {
      rawText += decoded;
      if (rawText.indexOf('data:') !== -1) {
        isSse = true;
        rawText = '';
      }
    }
    // 空格可选：部分网关输出 'data:[DONE]'
    if (/data:[ \t]*\[DONE\]/.test(tail)) {
      streamDone = true;
      break;
    }
  }

  if (streamDone) {
    try { await reader.cancel(); } catch (e) { /* 服务器已关流则忽略 */ }
  }

  if (!isSse) {
    var bodyText = rawText + decoder.decode();
    try {
      return { content: JSON.parse(bodyText), format: 'json' };
    } catch (e) {
      return { content: bodyText, format: 'json' };
    }
  }

  return { content: parser.end(), format: 'sse' };
}
  // 解析 429 响应的 Retry-After 头（秒），用于限流重试等待；无头返回 0
  function parseRetryAfterMs(response) {
    try {
      var value = response.headers && response.headers.get('retry-after');
      if (!value) return 0;
      var seconds = parseInt(value, 10);
      if (!isNaN(seconds) && seconds >= 0) return seconds * 1000;
    } catch (e) { /* 无 headers 或不可读：回落退避计算 */ }
    return 0;
  }

  /** ±20% 抖动：防并发批量请求同步重试再次打满限流 */
  function jitter(delayMs) {
    return Math.max(0, Math.round(delayMs * (0.8 + Math.random() * 0.4)));
  }

  async function request(url, headers, body, opts) {
    opts = opts || {};
    var timeout = opts.timeout || 30000;
    var retries = opts.retries || 0;
    var retryDelay = opts.retryDelay !== undefined ? opts.retryDelay : 1000;
    var rateLimitRetries = opts.rateLimitRetries !== undefined ? opts.rateLimitRetries : 2;
    var fetchImpl = opts.fetch || defaultFetch();
    var externalSignal = opts.signal || null;
    var logger = opts.logger && typeof opts.logger === 'function' ? opts.logger : null;
    var timerApi = opts.timers && typeof opts.timers.setTimeout === 'function' ? opts.timers : null;
    var scheduleTimeout = timerApi
      ? function (fn, ms) { return timerApi.setTimeout(fn, ms); }
      : function (fn, ms) { return setTimeout(fn, ms); };
    var cancelTimeout = timerApi && typeof timerApi.clearTimeout === 'function'
      ? function (id) { timerApi.clearTimeout(id); }
      : function (id) { clearTimeout(id); };

    if (!fetchImpl) {
      throw RequestError('当前环境不支持 fetch', { type: 'network' });
    }
    if (externalSignal && externalSignal.aborted) {
      throw RequestError('请求已中止', { type: 'aborted', partial: '' });
    }

    // 网络错误与 429 限流各自独立计数（429 是服务器明确要求稍后的确定性信号）
    var networkUsed = 0;
    var rateUsed = 0;
    var lastRetry = null; // 'rate' | 'network'：决定下次退避基准
    var rateDelayMs = 0;  // 最近 429 响应的 Retry-After（毫秒）
    var lastError = null;

    for (var attempt = 0; ; attempt++) {
      if (attempt > 0) {
        var baseDelay = lastRetry === 'rate'
          ? (rateDelayMs > 0 ? rateDelayMs : rateUsed * retryDelay)
          : attempt * retryDelay;
        var delay = jitter(baseDelay);
        if (logger) logger('[AI Translator] Retry', { attempt: attempt, delayMs: delay });
        await new Promise(function (resolve) { scheduleTimeout(resolve, delay); });
        // 退避等待期间也可能收到外部中止（用户关掉弹窗）：不再发下一次请求
        if (externalSignal && externalSignal.aborted) {
          throw RequestError('请求已中止', { type: 'aborted', partial: '' });
        }
      }

      // 每次尝试新建 AbortController：重试后仍需超时保护
      var controller = new AbortController();
      var timeoutId = scheduleTimeout(function () { controller.abort(); }, timeout);
      // 外部中止信号（长连接断开/弹窗关闭/预取被取代）联动到内部控制器：
      // 超时与外部中止都走 AbortController，但事后按 signal.aborted 区分类型
      var externalAbortHandler = null;
      if (externalSignal) {
        externalAbortHandler = function () { controller.abort(); };
        externalSignal.addEventListener('abort', externalAbortHandler);
      }
      var streamState = { parser: null };
      var cleanup = function () {
        cancelTimeout(timeoutId);
        if (externalAbortHandler && externalSignal) {
          externalSignal.removeEventListener('abort', externalAbortHandler);
        }
      };
      // 已累积的部分译文（中途失败时随错误带出，UI 保留半截不清屏）
      var takePartial = function () {
        return streamState.parser ? streamState.parser.text() : '';
      };

      try {
        var response = await fetchImpl(url, {
          method: opts.method || 'POST',
          headers: headers,
          body: JSON.stringify(body),
          signal: controller.signal
        });

        if (!response.ok) {
          if (response.status === 429) {
            rateDelayMs = parseRetryAfterMs(response);
          }
          // 读错误体解析（仅在错误时消费 body，不触碰流式路径）
          var errText = await response.text();
          cleanup();
          throw parseHttpError(response.status, response.statusText, errText);
        }

        if (opts.stream) {
          // 流式：直接读 body（text() 会消费 body 使 getReader 失效），
          // 超时覆盖整个流式读取期间：abort 后 reader.read() 抛 AbortError → 归一为 timeout 错误
          var streamResult = await readStream(response, opts, streamState);
          cleanup();
          return streamResult;
        }

        var responseText = await response.text();

        var data;
        try {
          data = JSON.parse(responseText);
        } catch (e) {
          cleanup();
          throw RequestError('无法解析API响应: ' + responseText.substring(0, 100), { type: 'parse' });
        }

        cleanup();
        return { content: data };
      } catch (error) {
        cleanup();
        var gotPartial = takePartial();

        // 外部中止优先判定：abort 也可能以 AbortError / TypeError 的形式冒出来
        if (externalSignal && externalSignal.aborted) {
          throw RequestError('请求已中止', { type: 'aborted', partial: gotPartial });
        }

        if (error.name === 'AbortError') {
          throw RequestError('请求超时（' + timeout + 'ms）', { type: 'timeout', partial: gotPartial });
        }

        if (error.name === 'RequestError') {
          // 429 限流：按 rateLimitRetries 独立重试；其他 http/parse 错误不重试
          if (error.type === 'http' && error.status === 429 && !gotPartial && rateUsed < rateLimitRetries) {
            rateUsed++;
            lastRetry = 'rate';
            continue;
          }
          throw error;
        }

        // 网络错误：按 retries 重试。已收到部分内容时**不重试**：
        // 重发会从头推一遍增量，界面上出现重复文本（也白烧配额）
        if (!gotPartial && networkUsed < retries) {
          networkUsed++;
          lastRetry = 'network';
          if (!lastError) lastError = error;
          continue;
        }

        // 重试耗尽（或未重试）：保留真实原因（DNS/证书/连接拒绝…），不固定为一句笼统文案
        var failure = error && error.message ? error.message : '网络请求失败';
        throw RequestError(failure, { type: 'network', cause: error, partial: gotPartial });
      }
    }
  }

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { request: request, RequestError: RequestError };
}
