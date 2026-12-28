/**
 * 本地 AI 注入错误分类与候选尝试循环 — 纯逻辑（node 可测，双模式加载）
 *
 * 背景：本地翻译会按候选顺序逐个向标签页 MAIN world 注入并翻译。
 *   - 候选级失败（标签页已关闭/不存在、无帧、chrome:// 或扩展页拒绝注入、
 *     空注入结果等）：说明「此候选不可用」，应继续尝试下一个候选；
 *   - 全局致命失败（内置 AI 不可用、语言包未安装、语言对不支持、超时等）：
 *     换哪个标签页都一样，必须立即中止，且不得误降级到远程 API。
 *
 * interface:
 *   BuiltInAIErrors.classifyError(errorOrMessage) → 'candidate' | 'fatal'
 *   BuiltInAIErrors.isCandidateError(errorOrMessage) → boolean
 *   BuiltInAIErrors.runCandidates(candidates, attempt, options) → Promise<
 *     { status: 'ok', value, candidate } |
 *     { status: 'fatal', error } |
 *     { status: 'exhausted', error }
 *   >
 *
 * 双模式加载：浏览器 top-level var 全局（service worker 用 importScripts），node 用 module.exports。
 * 无 top-level chrome/DOM 依赖。
 */
var BuiltInAIErrors = (function () {
  // 只有明确的候选级失败才放入白名单；未知错误按 fatal 处理（保持既有保守行为）。
  var CANDIDATE_PATTERNS = [
    /Cannot access contents/i,
    /Cannot access a chrome/i,
    /extensions gallery cannot be scripted/i,
    /cannot be scripted/i,
    /Frame with ID/i,
    /No frame with id/i,
    /frame was removed/i,
    /No tab with id/i,
    /tab was closed/i,
    /tab is closed/i,
    /tab not found/i,
    /Tabs cannot be edited/i,
    /注入脚本无返回值/,
    /本地翻译注入未就绪/,
    /翻译结果为空/,
    /无法获取当前页面/
  ];

  function messageOf(errorOrMessage) {
    if (typeof errorOrMessage === 'string') return errorOrMessage;
    if (errorOrMessage && typeof errorOrMessage.message === 'string') {
      return errorOrMessage.message;
    }
    return '';
  }

  /**
   * 分类本地注入/翻译错误：'candidate' 表示换下一个候选页可能成功，'fatal' 表示全局中止。
   */
  function classifyError(errorOrMessage) {
    var message = messageOf(errorOrMessage);
    if (!message) return 'fatal';
    for (var i = 0; i < CANDIDATE_PATTERNS.length; i++) {
      if (CANDIDATE_PATTERNS[i].test(message)) return 'candidate';
    }
    return 'fatal';
  }

  function isCandidateError(errorOrMessage) {
    return classifyError(errorOrMessage) === 'candidate';
  }

  /**
   * 逐个尝试候选标签页：
   *   - attempt(candidate, index) 成功 → { status: 'ok', value, candidate }
   *   - 候选级错误 → 通知 onCandidateError 并继续下一个
   *   - 致命错误 → 立即返回 { status: 'fatal', error }，不再尝试剩余候选
   *   - 全部候选耗尽 → { status: 'exhausted', error: 最后一个错误或 null }
   */
  async function runCandidates(candidates, attempt, options) {
    var list = Array.isArray(candidates) ? candidates : [];
    var onCandidateError = options && typeof options.onCandidateError === 'function'
      ? options.onCandidateError
      : null;
    var lastError = null;

    for (var i = 0; i < list.length; i++) {
      var candidate = list[i];
      try {
        var value = await attempt(candidate, i);
        return { status: 'ok', value: value, candidate: candidate };
      } catch (err) {
        lastError = err;
        if (isCandidateError(err)) {
          if (onCandidateError) {
            try { onCandidateError(err, candidate, i); } catch (e) { /* 观察者异常不影响主流程 */ }
          }
          continue;
        }
        return { status: 'fatal', error: err };
      }
    }

    return { status: 'exhausted', error: lastError };
  }

  return {
    classifyError: classifyError,
    isCandidateError: isCandidateError,
    runCandidates: runCandidates
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { BuiltInAIErrors: BuiltInAIErrors };
}
