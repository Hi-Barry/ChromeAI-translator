/**
 * 消息协议模块 - 收敛扩展页广播核对与内容脚本直投逻辑
 *
 * 统一消息分发规则：
 *  - 带 _targetTabId（扩展页 chrome.runtime.sendMessage 广播路径）：
 *    chrome.tabs.getCurrent 核对，命中才调用 handler，未命中响应 { success:false, skipped:true }
 *  - 无 _targetTabId（普通页 chrome.tabs.sendMessage 直投）：直接调用 handler
 *  - 始终返回 true 保持异步响应通道；handler 负责调用 sendResponse
 *
 * 双模式加载：
 *  - 浏览器：content script / pdf-viewer <script> / background importScripts
 *  - 测试：node require（module.exports 分支，测试注入假 chrome.tabs）
 * 无 top-level chrome/DOM 依赖（chrome 仅在调用时访问）。
 */

var MessageUtils = (function () {
  /**
   * 判定标签页是否为 chrome-extension:// 扩展页
   * @param {{url?: string}} tab
   * @returns {boolean}
   */
  function isExtensionPage(tab) {
    return typeof tab === 'object' && tab !== null &&
      typeof tab.url === 'string' && tab.url.startsWith('chrome-extension://');
  }

  /**
   * 统一消息分发入口
   * @param {Object} request - 消息负载（含可选 _targetTabId）
   * @param {Object} sender - chrome 消息发送者信息
   * @param {Function} sendResponse - 响应回调
   * @param {Function} handler - (sendResponse) => void，仅在目标命中/直投时调用
   * @returns {boolean} true，保持异步响应通道
   */
  function handleTabMessage(request, sender, sendResponse, handler) {
    if (request._targetTabId !== undefined) {
      try {
        chrome.tabs.getCurrent(function (tab) {
          if (!tab || tab.id !== request._targetTabId) {
            sendResponse({ success: false, skipped: true });
            return;
          }
          handler(sendResponse);
        });
        return true; // 异步响应
      } catch (e) {
        // 极少见：当前上下文无 tabs.getCurrent，直接放行
      }
    }
    handler(sendResponse);
    return true;
  }

  /**
   * 安全发送消息：不改变消息协议，只保证发送失败不会留下未处理异常。
   * - 回调式路径：在回调里读取 chrome.runtime.lastError，避免 Chrome 报
   *   "Unchecked runtime.lastError"；
   * - Promise 路径：捕获 rejection（无接收方/上下文失效等场景）；
   * - 同步抛错（扩展上下文失效等）：吞掉，不影响调用方其余行为。
   * @param {Object} message - 消息负载
   * @param {Object} [runtime] - 可选 chrome.runtime 替代（测试注入）
   * @returns {boolean} 是否已发起发送
   */
  function sendSafely(message, runtime) {
    var rt = runtime || (typeof chrome !== 'undefined' ? chrome.runtime : null);
    if (!rt || typeof rt.sendMessage !== 'function') return false;
    try {
      var maybePromise = rt.sendMessage(message, function () {
        // 读取 lastError 以清除回调式错误标记；错误本身无需外泄到控制台
        void rt.lastError;
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(function () {}, function () {});
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  return {
    isExtensionPage: isExtensionPage,
    handleTabMessage: handleTabMessage,
    sendSafely: sendSafely
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { MessageUtils: MessageUtils };
}
