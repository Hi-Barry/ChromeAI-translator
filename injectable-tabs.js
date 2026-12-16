/**
 * 可注入标签页选择 — 纯逻辑（node 可测，双模式加载）
 *
 * 背景（审计 P1）：本地离线 AI 需要在普通网页的 MAIN world 注入脚本执行。
 * 侧边栏 / PDF viewer 发起、请求没有 sender.tab 时，后台必须挑一个标签页注入；
 * 早期实现按 `tab.id` 升序取第一个 http 页，会把**用户原文**送进用户根本没在看的站点。
 *
 * 规则（可预测、可测）：
 *   1. 只有 http(s) 普通页可注入（扩展页 / chrome:// 页面一律排除）；
 *   2. 排除发起请求自己的标签页（扩展页注入必然失败）；
 *   3. **当前窗口的活动标签页优先**——用户正在看的那一页；
 *   4. 其余候选按标签页 id 升序兜底（稳定、与浏览器会话顺序一致）。
 *
 * interface: InjectableTabs.selectInjectableTabs(tabs, { excludeTabId, activeTabId }) → number[]
 *            InjectableTabs.isInjectableUrl(url) → boolean
 *
 * 双模式加载：浏览器 top-level var 全局（service worker 用 importScripts），node 用 module.exports。
 * 无 top-level chrome/DOM 依赖。
 */
var InjectableTabs = (function () {
  /** @param {string} url @returns {boolean} 是否可注入 MAIN world 的普通网页 */
  function isInjectableUrl(url) {
    if (typeof url !== 'string' || url.length === 0) return false;
    if (url.indexOf('chrome://') === 0 || url.indexOf('chrome-extension://') === 0) return false;
    return url.indexOf('http://') === 0 || url.indexOf('https://') === 0;
  }

  /**
   * 候选注入标签页：活动页优先，其余按 id 升序。
   *
   * @param {Array<{id: number, url: string}>} tabs chrome.tabs.query({}) 的结果
   * @param {{excludeTabId?: number|null, activeTabId?: number|null}} [options]
   *        excludeTabId：发起请求的标签页（扩展页，不可注入）
   *        activeTabId：当前窗口的活动标签页（缺失时不特殊对待）
   * @returns {number[]} 可注入的 tabId，顺序即注入尝试顺序
   */
  function selectInjectableTabs(tabs, options) {
    var opts = options || {};
    var excludeTabId = opts.excludeTabId;
    var activeTabId = opts.activeTabId;
    var ids = [];
    var seen = {};

    (tabs || []).forEach(function (tab) {
      if (!tab || typeof tab.id !== 'number') return;
      if (excludeTabId && tab.id === excludeTabId) return;
      if (!isInjectableUrl(tab.url)) return;
      if (seen[tab.id]) return;
      seen[tab.id] = true;
      ids.push(tab.id);
    });

    // 兜底顺序：按 id 升序，行为可预测（不依赖 tabs.query 的返回顺序）
    ids.sort(function (a, b) { return a - b; });

    // 活动页优先：用户正在看的那一页才是原文该去的地方
    if (typeof activeTabId === 'number') {
      var index = ids.indexOf(activeTabId);
      if (index > 0) {
        ids.splice(index, 1);
        ids.unshift(activeTabId);
      }
    }
    return ids;
  }

  return {
    isInjectableUrl: isInjectableUrl,
    selectInjectableTabs: selectInjectableTabs
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { InjectableTabs: InjectableTabs };
}
