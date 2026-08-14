/**
 * 本地 AI 纯核模块 — Chrome 内置 Translator/LanguageDetector 的可测纯逻辑
 *
 * 用途：注入 MAIN world 的字符串无法引用外部模块，因此核函数通过 .toString()
 * 在注入时展开嵌入（保持自包含）；node 侧直接 require 测试同一份实现。
 *
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 无 top-level chrome/DOM 依赖（window 依赖全部参数化注入）。
 */

var BuiltInAICore = (function () {
  /** 内置 AI 超时常量（唯一出处；注入展开时序列化为字符串） */
  var TIMEOUTS = {
    DETECTOR_CREATE: 5000,       // LanguageDetector 初始化超时
    DETECTOR_DETECT: 3000,       // 语言检测超时
    TRANSLATOR_CREATE: 30000,    // Translator 初始化超时
    TRANSLATOR_EXECUTE: 30000,   // 翻译执行超时
    AVAILABILITY_CHECK: 5000     // availability 检查超时
  };

  /** 带超时的 Promise 包装（自包含，无外部依赖） */
  function withTimeout(promise, ms, errorMessage) {
    return Promise.race([
      promise,
      new Promise(function (_, reject) {
        setTimeout(function () { reject(new Error(errorMessage)); }, ms);
      })
    ]);
  }

  /**
   * 检测源语言。优先用传入的 LanguageDetector API，失败回退 'en'。
   * 'en' 兜底原因：用户翻译场景中英文最常见，且 en→X 是支持最全的语言对。
   * DetectorAPI 由注入壳传入（window.LanguageDetector / window.ai.languageDetector），
   * 测试时注入 fake，保证核本身零 window 依赖。
   * timeouts 为可选超时覆盖（内部 seam，测试加速用；默认 TIMEOUTS）。
   * @returns {Promise<{sourceLang: string, detected: boolean, error?: string}>}
   */
  async function detectSourceLanguage(text, DetectorAPI, timeouts) {
    var t = timeouts || TIMEOUTS;
    if (!DetectorAPI) {
      // 旧版 Chrome 无 LanguageDetector，回退 'en'
      return { sourceLang: 'en', detected: false };
    }
    try {
      var detector = await withTimeout(
        DetectorAPI.create(),
        t.DETECTOR_CREATE,
        '语言检测器初始化超时'
      );
      var results = await withTimeout(
        detector.detect(text),
        t.DETECTOR_DETECT,
        '语言检测超时'
      );
      // results 是 [{detectedLanguage, confidence}] 数组，取置信度最高项
      if (results && results.length > 0 && results[0].detectedLanguage) {
        return { sourceLang: results[0].detectedLanguage, detected: true };
      }
      return { sourceLang: 'en', detected: false };
    } catch (e) {
      console.warn('[Built-in AI] Language detection failed, fallback to en:', e.message);
      return { sourceLang: 'en', detected: false, error: e.message };
    }
  }

  /**
   * 格式化错误信息为人类可读的诊断报告（9 层降级分支）
   * @param {Error} err - create() 抛出的原始错误
   * @param {string} diagnosis - availability 返回的诊断值
   * @param {string} sourceLang - 检测到的源语言
   * @param {string} targetLang - 目标语言（BCP 47）
   * @returns {string} 格式化的错误消息
   */
  function formatDiagnosticError(err, diagnosis, sourceLang, targetLang) {
    var errName = err.name || 'Error';
    var errMsg = err.message || '未知错误';

    var parts = [];
    parts.push('离线翻译失败');
    parts.push('');
    parts.push('【技术诊断】');
    parts.push('  API 状态 (availability): ' + diagnosis);
    parts.push('  源语言: ' + sourceLang + ' → 目标语言: ' + targetLang);
    parts.push('  错误类型: ' + errName);
    parts.push('  错误详情: ' + errMsg);

    // 常见错误类型给出针对性建议
    if (errName === 'NotAllowedError' || errMsg.indexOf('user activation') !== -1 || errMsg.indexOf('gesture') !== -1) {
      parts.push('');
      parts.push('【可能原因】需要用户交互授权');
      parts.push('  请先点击页面任意位置，再选中文本进行翻译。');
    } else if (errName === 'NotReadableError') {
      parts.push('');
      parts.push('【可能原因】模型文件正在下载或已损坏');
      parts.push('  请访问 chrome://on-device-translation-internals/ 重新安装语言包。');
    } else if (diagnosis === 'readily' || diagnosis === 'available') {
      parts.push('');
      parts.push('【注意】语言包显示已安装（availability=' + diagnosis + '），但初始化失败。');
      parts.push('  这通常是因为：');
      parts.push('  1) 模型正在加载到内存中（首次使用需 20-30 秒）');
      parts.push('  2) 需要在页面上有用户交互操作');
      parts.push('  请稍等片刻后重试，或访问 chrome://on-device-translation-internals/ 检查。');
    } else if (diagnosis === 'check_failed') {
      parts.push('');
      parts.push('【可能原因】无法检查语言包状态，API 可能未初始化完成');
      parts.push('  请确保已开启 chrome://flags/#translation-api 并重启浏览器。');
    }

    return parts.join('\n');
  }

  return {
    TIMEOUTS: TIMEOUTS,
    withTimeout: withTimeout,
    detectSourceLanguage: detectSourceLanguage,
    formatDiagnosticError: formatDiagnosticError
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { BuiltInAICore: BuiltInAICore };
}
