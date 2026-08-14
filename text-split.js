/**
 * 文本切分模块 - 区块翻译的句子切分与阈值判定
 *
 * 双模式加载：
 *  - 浏览器：top-level var 绑定为全局变量，content script 直接引用
 *  - 测试：node require（module.exports 分支）
 * 无 top-level chrome/DOM 依赖，纯逻辑。
 */

// 超过该长度才按句切分（避免逐句请求放大延迟与费用）
var SPLIT_THRESHOLD = 2000;

/**
 * 判断文本是否需要按句切分
 * @param {string} text - 已归一化空白的目标文本
 * @returns {boolean}
 */
function needsSplitting(text) {
  return text.length > SPLIT_THRESHOLD;
}

// 常见英文缩写（句号后跟大写不切分的豁免名单）
var ABBREVIATIONS = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'sr', 'jr', 'vs', 'etc', 'e.g', 'i.e', 'u.s', 'u.k']);

/**
 * 判断标点前的 token 是否为常见缩写（如 "Mr."、"U.S."）
 */
function isAbbreviation(text, matchIndex) {
  var m = text.slice(0, matchIndex + 1).match(/([A-Za-z]+(?:[.][A-Za-z]+)*)\.$/);
  if (!m) return false;
  return ABBREVIATIONS.has(m[1].toLowerCase());
}

/**
 * 按句末标点切分文本（保留标点，丢弃其后空白，join 时用空格补回）
 * - 英文：[.!?] 后跟空白 + 大写/数字/引号 → 句末；常见缩写（Mr./Dr./U.S. 等）豁免
 * - 中文：[。！？] 是明确句末标点（中文句间无空格），直接切
 * @param {string} text
 * @returns {string[]} 非空句子数组
 */
function splitSentences(text) {
  var re = /[.!?](?=\s+[A-Z0-9"'])|[。！？]/g;
  var chunks = [];
  var prev = 0;
  var match;
  while ((match = re.exec(text)) !== null) {
    // 英文缩写豁免：跳过该匹配，继续向后扫描
    if (isAbbreviation(text, match.index)) continue;
    // 切片包含到标点为止（不含标点后的空白）
    chunks.push(text.slice(prev, match.index + 1).trim());
    // 跳过标点后的空白
    var after = text.slice(match.index + 1);
    var leadingWsMatch = after.match(/^\s+/);
    prev = match.index + 1 + (leadingWsMatch ? leadingWsMatch[0].length : 0);
  }
  var remaining = text.slice(prev).trim();
  if (remaining) chunks.push(remaining);
  return chunks.filter(Boolean);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    SPLIT_THRESHOLD: SPLIT_THRESHOLD,
    needsSplitting: needsSplitting,
    splitSentences: splitSentences,
    isAbbreviation: isAbbreviation
  };
}
