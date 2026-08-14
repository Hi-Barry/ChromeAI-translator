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

  return {
    isExtensionPage: isExtensionPage,
    handleTabMessage: handleTabMessage
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { MessageUtils: MessageUtils };
}
