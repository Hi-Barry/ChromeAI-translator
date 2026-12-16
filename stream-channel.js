/**
 * 长连接通道模块 — 内容脚本 ↔ 后台的流式翻译通道（增量 / 完成 / 错误）
 *
 * 为什么用长连接而不是每片一条 runtime.sendMessage：
 *   - 一次性通道在扩展页场景要做 _targetTabId 广播核对，长连接天然一对一、无需路由核对；
 *   - 请求标识（requestId）与请求生命周期绑定：在途表按连接隔离，迟到/串号消息直接丢弃；
 *   - MV3 下长连接存活覆盖思考模型的长请求窗口（超时/中止策略由上层负责）。
 *
 * 协议（每条消息都带 requestId，增量/完成/错误三类）：
 *   客户端 → 服务端：{ type:'translate', requestId, text }
 *   服务端 → 客户端：{ type:'delta',  requestId, delta }
 *                    { type:'done',   requestId, translation, mode }
 *                    { type:'error',  requestId, error }
 *
 * interface:
 *   - createClient({ connect }) → { translate(text, handlers), dispose() }
 *       connect()               返回 chrome.runtime.Port 形状的对象（可注入，node 可测）
 *       translate(text, {onDelta}) → Promise<{translation, mode}>
 *         传输层失败（建连失败/连接断开）以 err.transport === true 拒绝，调用方可降级到
 *         原有一次性消息通道；后台返回的翻译错误不带该标志（不能降级重发）。
 *   - createServer({ translate }) → { handlePort(port) }
 *       translate(text, handlers, port) → Promise<{translation, mode}>
 *       handlers.onDelta(delta) 由后台翻译流程逐片调用。
 *
 * 双模式加载：浏览器 top-level var 全局（background importScripts / content script），
 * node require（module.exports）。无 top-level chrome/DOM 依赖。
 */

var StreamChannel = (function () {
  var PORT_NAME = 'ai-translator-stream';
  var TYPE_TRANSLATE = 'translate';
  var TYPE_DELTA = 'delta';
  var TYPE_DONE = 'done';
  var TYPE_ERROR = 'error';

  /** 传输层错误：调用方据此决定是否降级到一次性通道 */
  function transportError(message) {
    var err = new Error(message || '翻译通道不可用');
    err.transport = true;
    return err;
  }

  // ==================== 客户端（内容脚本 / 侧边栏） ====================

  function createClient(deps) {
    var connect = deps && deps.connect;
    var port = null;
    var pending = new Map(); // requestId → { resolve, reject, onDelta }
    var seq = 0;

    function failAll(message) {
      var entries = Array.from(pending.values());
      pending.clear();
      entries.forEach(function (entry) { entry.reject(transportError(message)); });
    }

    function dispatch(msg) {
      if (!msg || typeof msg.requestId !== 'string') return;
      var entry = pending.get(msg.requestId);
      if (!entry) return; // 未知/已结算的标识：迟到消息直接丢弃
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
      if (msg.type === TYPE_DONE) {
        pending.delete(msg.requestId);
        entry.resolve({ translation: msg.translation, mode: msg.mode });
        return;
      }
      if (msg.type === TYPE_ERROR) {
        pending.delete(msg.requestId);
        entry.reject(new Error(msg.error || '翻译失败'));
      }
    }

    function ensurePort() {
      if (port) return port;
      if (typeof connect !== 'function') throw transportError('当前环境不支持长连接');
      var created = connect();
      created.onMessage.addListener(dispatch);
      created.onDisconnect.addListener(function () {
        port = null;
        failAll('翻译通道已断开，请重试');
      });
      port = created;
      return created;
    }

    function translate(text, handlers) {
      var requestId = 'req-' + (++seq);
      var target;
      try {
        target = ensurePort();
      } catch (e) {
        return Promise.reject(e && e.transport ? e : transportError(e && e.message));
      }
      return new Promise(function (resolve, reject) {
        pending.set(requestId, {
          resolve: resolve,
          reject: reject,
          onDelta: handlers && typeof handlers.onDelta === 'function' ? handlers.onDelta : null
        });
        try {
          target.postMessage({ type: TYPE_TRANSLATE, requestId: requestId, text: text });
        } catch (e) {
          pending.delete(requestId);
          reject(transportError(e && e.message));
        }
      });
    }

    function dispose() {
      failAll('翻译通道已关闭');
      if (port) {
        try { port.disconnect(); } catch (e) { /* 已断开 */ }
        port = null;
      }
    }

    return { translate: translate, dispose: dispose };
  }

  // ==================== 服务端（后台） ====================

  function createServer(deps) {
    var translate = deps && deps.translate;
    if (typeof translate !== 'function') {
      throw new Error('StreamChannel.createServer 需要注入 translate');
    }

    function handlePort(port) {
      var pending = new Map(); // requestId → true：在途标记，兼作去重
      var closed = false;

      function post(msg) {
        if (closed) return;
        try {
          port.postMessage(msg);
        } catch (e) {
          // 连接已失效：后续消息不再尝试
          closed = true;
          pending.clear();
        }
      }

      port.onMessage.addListener(function (msg) {
        if (closed || !msg || msg.type !== TYPE_TRANSLATE) return;
        var requestId = msg.requestId;
        if (typeof requestId !== 'string' || requestId === '') return;
        if (pending.has(requestId)) return; // 同一连接内重复请求：不重复外发
        pending.set(requestId, true);

        var handlers = {
          onDelta: function (delta) {
            if (typeof delta !== 'string' || delta === '') return;
            post({ type: TYPE_DELTA, requestId: requestId, delta: delta });
          }
        };

        Promise.resolve()
          .then(function () { return translate(msg.text, handlers, port); })
          .then(function (result) {
            pending.delete(requestId);
            post({
              type: TYPE_DONE,
              requestId: requestId,
              translation: result && result.translation,
              mode: result && result.mode
            });
          })
          .catch(function (err) {
            pending.delete(requestId);
            post({
              type: TYPE_ERROR,
              requestId: requestId,
              error: (err && err.message) || '翻译失败'
            });
          });
      });

      port.onDisconnect.addListener(function () {
        closed = true;
        pending.clear();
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
