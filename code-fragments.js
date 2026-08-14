/**
 * 内联 <code> 占位符模块 — 混合文本块中代码片段保持原样不翻译
 *
 * 场景：`<td>Health checks. <code>--fix</code> auto-repairs.</td>` 这类混合块，
 * 整体翻译时 code 内容会被当普通文本翻译。方案：翻译前用占位符替换 code 内容
 * （buildPlaceholder），翻译后把占位符还原为原始 code 文本（restoreCodeFragments）。
 *
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 无 top-level chrome/DOM 依赖，纯逻辑。
 */

var CodeFragments = (function () {
  /** 占位符形如 [[c0]] [[c1]]：短、无空格、模型几乎不会改写 */
  var PREFIX = '[[c';
  var SUFFIX = ']]';
  var PLACEHOLDER_RE = /\[\[c(\d+)\]\]/g;

  /**
   * 生成第 i 个代码片段的占位符
   * @param {number} i - 片段序号（0 起）
   * @returns {string}
   */
  function placeholder(i) {
    return PREFIX + i + SUFFIX;
  }

  /**
   * 把译文中的占位符还原为原始代码片段
   * @param {string} text - 译文（含占位符）
   * @param {string[]} fragments - 原始代码片段列表（与占位符序号对应）
   * @returns {string} 还原后的译文；缺失索引的占位符原样保留（防信息丢失）
   */
  function restore(text, fragments) {
    return text.replace(PLACEHOLDER_RE, function (match, index) {
      var fragment = fragments[Number(index)];
      return fragment !== undefined ? fragment : match;
    });
  }

  return {
    placeholder: placeholder,
    restore: restore
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { CodeFragments: CodeFragments };
}
