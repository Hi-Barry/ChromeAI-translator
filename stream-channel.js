/**
 * 长连接通道模块 — 内容脚本 ↔ 后台的流式翻译通道（增量 / 思考 / 完成 / 错误）
 *
 * 为什么用长连接而不是每片一条 runtime.sendMessage：
 *   - 一次性通道在扩展页场景要做 _targetTabId 广播核对，长连接天然一对一、无需路由核对；
 *   - 请求标识（requestId）与请求生命周期绑定：在途表按连接隔离，迟到/串号消息直接丢弃；
 *   - MV3 下长连接存活覆盖思考模型的长请求窗口（超时/中止策略由上层负责）。
 *
 * 协议（每条消息都带 requestId）：
 *   客户端 → 服务端：{ type:'translate', requestId, text }
 *                    { type:'cancel',    requestId }        中止**某一条**在途请求。时点：
 *      弹窗关闭、重新翻译/清除、预取被更新的选中取代、选段模式退出（Esc/取消/还原/完成）、
 *      PDF 翻页放弃上一页。整页/PDF 批量走代际语义（丢弃陈旧结果，不逐条取消）。
 *      ⚠️ 长连接断开时客户端**发不出** cancel（端口已失效），后台在 onDisconnect 里
 *      中止该连接上全部在途请求；客户端侧不要指望断线后还能逐条取消。
 *   服务端 → 客户端：{ type:'delta',    requestId, delta }
 *                    { type:'thinking', requestId, seconds } 推理阶段每秒一次「思考中 · Ns」
 *                    { type:'done',     requestId, translation, mode }
 *                    { type:'error',    requestId, error, partial?, cancelled? }
 *
 * 中止语义（后台按请求标识持有中止句柄）：
 *   - 服务端为每个在途请求建一个 AbortController，经 handlers.signal 交给翻译实现，
 *     翻译实现把它传给 HTTP 深模块（request）。
 *   - 连接断开 → 该连接上所有在途请求立即中止；收到 cancel 消息 → 只中止对应请求。
 *   - 中止后：不再推送任何增量/完成/错误（迟到消息一律丢弃），底层即使仍在吐分片也不外发。
 *
 * interface:
 *   - createClient({ connect, reconnectDelayMs?, maxReconnectDelayMs? }) →
 *       { translate(text, handlers), request(text, handlers), cancelAll(), dispose() }
 *       connect()                       返回 chrome.runtime.Port 形状的对象（可注入，node 可测）
 *       translate → Promise<{translation, mode}>（等价 request(...).promise，保持旧调用方契约；
 *                   生产调用方都用 request()，因为需要 cancel 句柄）
 *       request   → { requestId, promise, cancel() }：cancel() 通知后台中止并以
 *                   err.cancelled === true 拒绝（预取被取代等静默场景用）
 *       cancelAll → 中止本连接上全部在途请求。只适用于「整条连接作废」的调用方；
 *                   弹窗请求与预取共用一条连接时不能用（会连坐另一类请求）
 *       dispose   → 结算全部在途请求并断开端口（页面卸载/测试清理）
 *       handlers: { onDelta(delta), onThinking(seconds) }
 *       reconnectDelayMs  建连失败后的可选重连退避基数（0 = 不等待，默认 0；指数增长到上限）
 *       传输层失败（建连失败/连接断开）以 err.transport === true 拒绝，调用方可降级到
 *       原有一次性消息通道；后台返回的翻译错误不带该标志（不能降级重发）。
 *   - createServer({ translate, heartbeatMs? }) → { handlePort(port) }
 *       translate(text, handlers, port) → Promise<{translation, mode}>
 *       handlers: { requestId, signal, onDelta(delta), onReasoning(text) }
 *       onReasoning 只驱动思考计时（推理原文不外发、不进结果区）；
 *       heartbeatMs 思考心跳间隔（默认 1000ms）。
 *
 * 双模式加载：浏览器 top-level var 全局（background importScripts / content script），
 * node require（module.exports）。无 top-level chrome/DOM 依赖。
 */

var StreamChannel = (function () {
  var PORT_NAME = 'ai-translator-stream';
  var TYPE_TRANSLATE = 'translate';
  var TYPE_CANCEL = 'cancel';
  var TYPE_DELTA = 'delta';
  var TYPE_THINKING = 'thinking';
  var TYPE_DONE = 'done';
  var TYPE_ERROR = 'error';
  var DEFAULT_HEARTBEAT_MS = 1000;
  var DEFAULT_MAX_RECONNECT_MS = 5000;

  /** 传输层错误：调用方据此决定是否降级到一次性通道 */
  function transportError(message) {
    var err = new Error(message || '翻译通道不可用');
    err.transport = true;
    return err;
  }

  // ==================== 客户端（内容脚本 / 侧边栏） ====================

  function createClient(deps) {
    var connect = deps && deps.connect;
    var reconnectDelayMs = deps && typeof deps.reconnectDelayMs === 'number' ? deps.reconnectDelayMs : 0;
    var maxReconnectDelayMs = deps && typeof deps.maxReconnectDelayMs === 'number'
      ? deps.maxReconnectDelayMs
      : DEFAULT_MAX_RECONNECT_MS;
    var port = null;
    var pending = new Map(); // requestId → entry
    var seq = 0;
    var connectAttempts = 0;  // 连续建连失败次数（成功即清零）
    var nextConnectAt = 0;    // 退避窗口结束时刻

    function settle(entry) {
      entry.settled = true;
    }

    function failAll(message) {
      var entries = Array.from(pending.values());
      pending.clear();
      entries.forEach(function (entry) {
        settle(entry);
        entry.reject(transportError(message));
      });
    }

    function dispatch(msg) {
      if (!msg || typeof msg.requestId !== 'string') return;
      var entry = pending.get(msg.requestId);
      if (!entry || entry.settled) return; // 未知/已结算/已取消：迟到消息直接丢弃
      if (msg.type === TYPE_DELTA) {
        if (typeof msg.delta === 'string' && entry.onDelta) {
          try {
            entry.onDelta(msg.delta);
          } catch (e) {
            // 渲染回调异常不得破坏协议状态（否则后续请求会卡在 pending 里）
          }
        }
        return;
      }
      if (msg.type === TYPE_THINKING) {
        if (typeof msg.seconds === 'number' && entry.onThinking) {
          try {
            entry.onThinking(msg.seconds);
          } catch (e) {
            // 同上
          }
        }
        return;
      }
      if (msg.type === TYPE_DONE) {
        pending.delete(msg.requestId);
        settle(entry);
        entry.resolve({ translation: msg.translation, mode: msg.mode });
        return;
      }
      if (msg.type === TYPE_ERROR) {
        pending.delete(msg.requestId);
        settle(entry);
        var err = new Error(msg.error || '翻译失败');
        // 部分内容：流式中途失败时已渲染的文本由服务端带回，UI 保留半截不清屏
        if (msg.partial) err.partial = msg.partial;
        if (msg.cancelled) err.cancelled = true;
        entry.reject(err);
      }
    }

    function connectNow() {
      var created = connect();
      if (!created) throw transportError('长连接不可用');
      created.onMessage.addListener(dispatch);
      created.onDisconnect.addListener(function () {
        // 旧端口的迟到断开事件不得清掉新连接的在途表
        if (port !== created) return;
        port = null;
        failAll('翻译通道已断开，请重试');
      });
      port = created;
      connectAttempts = 0;
      nextConnectAt = 0;
      return created;
    }

    /** 取连接：建连失败按可选退避（指数增长到上限）推迟下一次尝试 */
    function ensurePort() {
      if (port) return Promise.resolve(port);
      if (typeof connect !== 'function') {
        return Promise.reject(transportError('当前环境不支持长连接'));
      }
      var waitMs = nextConnectAt - Date.now();
      var gate = waitMs > 0
        ? new Promise(function (resolve) { setTimeout(resolve, waitMs); })
        : Promise.resolve();
      return gate.then(function () {
        if (port) return port;
        try {
          return connectNow();
        } catch (e) {
          connectAttempts++;
          var delay = reconnectDelayMs > 0
            ? Math.min(reconnectDelayMs * Math.pow(2, connectAttempts - 1), maxReconnectDelayMs)
            : 0;
          nextConnectAt = delay > 0 ? Date.now() + delay : 0;
          throw transportError(e && e.message);
        }
      });
    }

    function request(text, handlers) {
      var requestId = 'req-' + (++seq);
      var entry = {
        settled: false,
        cancelled: false,
        target: null,
        resolve: null,
        reject: null,
        onDelta: handlers && typeof handlers.onDelta === 'function' ? handlers.onDelta : null,
        onThinking: handlers && typeof handlers.onThinking === 'function' ? handlers.onThinking : null
      };

      var promise = new Promise(function (resolve, reject) {
        entry.resolve = resolve;
        entry.reject = reject;
        pending.set(requestId, entry);
        ensurePort().then(function (target) {
          entry.target = target;
          if (entry.cancelled || entry.settled) return; // 建连期间已被取消
          try {
            target.postMessage({ type: TYPE_TRANSLATE, requestId: requestId, text: text });
          } catch (e) {
            pending.delete(requestId);
            settle(entry);
            reject(transportError(e && e.message));
          }
        }, function (error) {
          pending.delete(requestId);
          settle(entry);
          reject(error && error.transport ? error : transportError(error && error.message));
        });
      });

      function cancel() {
        if (entry.settled) return;
        entry.cancelled = true;
        pending.delete(requestId);
        settle(entry);
        // 通知后台中止在途请求（不再白烧配额）
        if (entry.target) {
          try {
            entry.target.postMessage({ type: TYPE_CANCEL, requestId: requestId });
          } catch (e) {
            // 连接已失效：后台侧会随断开清理
          }
        }
        var err = new Error('翻译已取消');
        err.cancelled = true;
        entry.reject(err);
      }

      return { requestId: requestId, promise: promise, cancel: cancel };
    }

    function translate(text, handlers) {
      return request(text, handlers).promise;
    }

    function cancelAll() {
      Array.from(pending.keys()).forEach(function (requestId) {
        var entry = pending.get(requestId);
        if (!entry) return;
        entry.cancelled = true;
        pending.delete(requestId);
        settle(entry);
        if (entry.target) {
          try {
            entry.target.postMessage({ type: TYPE_CANCEL, requestId: requestId });
          } catch (e) {
            // 连接已失效
          }
        }
        var err = new Error('翻译已取消');
        err.cancelled = true;
        entry.reject(err);
      });
    }

    function dispose() {
      failAll('翻译通道已关闭');
      if (port) {
        try { port.disconnect(); } catch (e) { /* 已断开 */ }
        port = null;
      }
    }

    return { translate: translate, request: request, cancelAll: cancelAll, dispose: dispose };
  }

  // ==================== 服务端（后台） ====================

  function createServer(deps) {
    var translate = deps && deps.translate;
    var heartbeatMs = deps && typeof deps.heartbeatMs === 'number' ? deps.heartbeatMs : DEFAULT_HEARTBEAT_MS;
    if (typeof translate !== 'function') {
      throw new Error('StreamChannel.createServer 需要注入 translate');
    }

    function handlePort(port) {
      var pending = new Map(); // requestId → { controller, cancelled, heartbeat, seconds }
      var closed = false;

      function post(msg) {
        if (closed) return;
        try {
          port.postMessage(msg);
        } catch (e) {
          // 连接已失效：立即中止该连接上全部在途请求（不留下白跑的 fetch）
          closed = true;
          abortAll('翻译通道已关闭');
        }
      }

      function stopHeartbeat(entry) {
        if (entry.heartbeat !== null) {
          clearInterval(entry.heartbeat);
          entry.heartbeat = null;
        }
      }

      /** 中止并移出在途表：此后该请求的任何迟到分片都不会再外发 */
      function abortRequest(entry) {
        entry.cancelled = true;
        stopHeartbeat(entry);
        if (entry.controller) {
          try { entry.controller.abort(); } catch (e) { /* 已中止 */ }
        }
      }

      function abortAll() {
        pending.forEach(function (entry) { abortRequest(entry); });
        pending.clear();
      }

      port.onMessage.addListener(function (msg) {
        if (closed || !msg) return;

        // 取消：只中止对应请求（长连接断开由 onDisconnect 统一处理）
        if (msg.type === TYPE_CANCEL) {
          var cancelledEntry = pending.get(msg.requestId);
          if (!cancelledEntry) return;
          pending.delete(msg.requestId);
          abortRequest(cancelledEntry);
          return;
        }

        if (msg.type !== TYPE_TRANSLATE) return;
        var requestId = msg.requestId;
        if (typeof requestId !== 'string' || requestId === '') return;
        if (pending.has(requestId)) return; // 同一连接内重复请求：不重复外发

        var controller = typeof AbortController === 'function' ? new AbortController() : null;
        var entry = { controller: controller, cancelled: false, heartbeat: null, seconds: 0 };
        pending.set(requestId, entry);

        var handlers = {
          requestId: requestId,
          // 翻译实现把它传给 HTTP 深模块：中止时 fetch 真正断开
          signal: controller ? controller.signal : null,
          onDelta: function (delta) {
            if (entry.cancelled) return; // 已中止：不再推送增量
            if (typeof delta !== 'string' || delta === '') return;
            stopHeartbeat(entry); // 正文首字到达：思考阶段结束
            post({ type: TYPE_DELTA, requestId: requestId, delta: delta });
          },
          onReasoning: function (text) {
            if (entry.cancelled || entry.heartbeat !== null) return;
            // 推理原文不外发：只用「思考中 · Ns」计时告诉用户模型还在想
            entry.heartbeat = setInterval(function () {
              if (entry.cancelled) return;
              entry.seconds++;
              post({ type: TYPE_THINKING, requestId: requestId, seconds: entry.seconds });
            }, heartbeatMs);
          }
        };

        Promise.resolve()
          .then(function () { return translate(msg.text, handlers, port); })
          .then(function (result) {
            if (entry.cancelled) return; // 已中止：不回完成消息
            pending.delete(requestId);
            stopHeartbeat(entry);
            post({
              type: TYPE_DONE,
              requestId: requestId,
              translation: result && result.translation,
              mode: result && result.mode
            });
          })
          .catch(function (err) {
            if (entry.cancelled) return; // 已中止：不回错误消息（调用方已本地结算）
            pending.delete(requestId);
            stopHeartbeat(entry);
            var message = {
              type: TYPE_ERROR,
              requestId: requestId,
              error: (err && err.message) || '翻译失败'
            };
            // 部分内容：中途失败时把已累积文本带回，UI 保留已渲染半截
            if (err && err.partial) message.partial = err.partial;
            if (err && err.cancelled) message.cancelled = true;
            post(message);
          });
      });

      port.onDisconnect.addListener(function () {
        closed = true;
        abortAll();
      });
    }

    return { handlePort: handlePort };
  }

  return {
    PORT_NAME: PORT_NAME,
    createClient: createClient,
    createServer: createServer
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { StreamChannel: StreamChannel };
}
