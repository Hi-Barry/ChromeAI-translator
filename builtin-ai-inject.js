/**
 * 本地 AI 翻译注入脚本 — 通过 chrome.scripting.executeScript({ files }) 注入 MAIN world
 *
 * 机制（两段式注入，背景层 translateWithBuiltInAI 编排）：
 *   1. files 注入 ['builtin-ai-core.js', 'builtin-ai-inject.js']：
 *      builtin-ai-core.js 以 top-level var 注册全局 BuiltInAICore（纯核：超时/语言检测/诊断），
 *      本文件定义主流程并注册到 window.__aiTranslatorBuiltIn
 *   2. func 注入携带参数调用 window.__aiTranslatorBuiltIn(text, targetLang)
 *
 * 自包含约束：本文件只依赖注入的全局 BuiltInAICore 与 window（MAIN world 可用），
 * 不引用任何扩展 API。核逻辑与超时常量单份定义于 builtin-ai-core.js（node 可测）。
 */
(function () {
  // 无条件覆盖注册，绝不信任页面上已存在的同名全局：
  // 页面脚本可以先定义 window.__aiTranslatorBuiltIn，后台随后会把**用户原文**传进来——
  // 若沿用页面的预置函数，原文可被截获、译文可被伪造。重复注入只是重新赋值一个函数，成本可忽略。

  /**
   * 翻译主流程（与 builtin-ai-core.js 的核函数配合）
   * 支持两种 API 命名空间：
   *   - window.Translator（Chrome 138+ 正式 API）
   *   - window.ai.translator（Chrome 131-137 实验阶段）
   *
   * @param {string} text - 要翻译的文本
   * @param {string} targetLang - BCP 47 目标语言码（如 'zh', 'en'）
   * @returns {Promise<{translation?: string, error?: string}>}
   */
  async function aiBuiltInTranslate(text, targetLang) {
    var TIMEOUTS = BuiltInAICore.TIMEOUTS;

    // 获取 Translator API（兼容新旧命名空间）
    function getTranslatorAPI() {
      if (typeof window.Translator !== 'undefined' && typeof window.Translator.create === 'function') {
        return window.Translator;
      }
      if (window.ai && window.ai.translator && typeof window.ai.translator.create === 'function') {
        return window.ai.translator;
      }
      return null;
    }

    // 获取 LanguageDetector API（兼容新旧命名空间）
    function getDetectorAPI() {
      if (typeof window.LanguageDetector !== 'undefined' && typeof window.LanguageDetector.create === 'function') {
        return window.LanguageDetector;
      }
      if (window.ai && window.ai.languageDetector && typeof window.ai.languageDetector.create === 'function') {
        return window.ai.languageDetector;
      }
      return null;
    }

    return (function () {
      return (async function () {
        try {
          // 1. 检查 API 可用性
          var TranslatorAPI = getTranslatorAPI();
          if (!TranslatorAPI) {
            return {
              error: 'Chrome 内置翻译 API 不可用。请确保：\n1) Chrome 版本 ≥ 131\n2) 已开启 chrome://flags/#translation-api\n3) 非无痕模式'
            };
          }

          // 2. 检测源语言（用 LanguageDetector，失败回退 'en'）
          var detectResult = await BuiltInAICore.detectSourceLanguage(text, getDetectorAPI());
          var sourceLang = detectResult.sourceLang;
          console.log('[Built-in AI] Source language: ' + sourceLang +
            (detectResult.detected ? ' (detected)' : ' (fallback)') +
            (detectResult.error ? ' [detection error: ' + detectResult.error + ']' : ''));

          // 3. 构建 create() 参数
          var createOptions = {
            sourceLanguage: sourceLang,
            targetLanguage: targetLang
          };

          // 4. 尝试 create()，带 monitor 回调跟踪下载进度
          var translator;
          var createErr = null;
          try {
            console.log('[Built-in AI] Calling Translator.create({ sourceLanguage: "' + sourceLang + '", targetLanguage: "' + targetLang + '" })');
            translator = await BuiltInAICore.withTimeout(
              TranslatorAPI.create(createOptions),
              TIMEOUTS.TRANSLATOR_CREATE,
              '翻译器初始化超时（' + (TIMEOUTS.TRANSLATOR_CREATE / 1000) + '秒）'
            );
          } catch (err) {
            createErr = err;
            console.error('[Built-in AI] Translator.create() failed:', err.name, err.message);
          }

          // 5. 如果 create() 成功，直接翻译
          // 内置翻译 API 会吞掉输入中的所有换行，无法保留原文段落结构。
          // 改为逐行翻译：按 \n 切分，非空行逐行 translate()，空行原样保留，最后拼回。
          if (translator) {
            console.log('[Built-in AI] Translator created, translating line by line...');
            var lines = text.split('\n');
            var translatedLines = [];
            for (var i = 0; i < lines.length; i++) {
              var line = lines[i];
              if (line.trim() === '') {
                translatedLines.push(line);
                continue;
              }
              var lineResult = await BuiltInAICore.withTimeout(
                translator.translate(line),
                TIMEOUTS.TRANSLATOR_EXECUTE,
                '翻译执行超时（' + (TIMEOUTS.TRANSLATOR_EXECUTE / 1000) + '秒）'
              );
              // 空值防御：translate() 异常返回 null/undefined/空串时回退原文行，避免拼出 "undefined"
              if (lineResult == null || String(lineResult).trim() === '') {
                lineResult = line;
              }
              translatedLines.push(lineResult);
            }
            var result = translatedLines.join('\n');

            if (!result || result.trim() === '') {
              return { error: '翻译结果为空，请重试' };
            }

            return { translation: result.trim() };
          }

          // 6. create() 失败 → 查 availability 做诊断
          var diagnosis = 'unknown';
          if (TranslatorAPI.availability) {
            try {
              diagnosis = await BuiltInAICore.withTimeout(
                TranslatorAPI.availability({
                  sourceLanguage: sourceLang,
                  targetLanguage: targetLang
                }),
                TIMEOUTS.AVAILABILITY_CHECK,
                '可用性检测超时'
              );
            } catch (e) {
              diagnosis = 'check_failed';
              console.error('[Built-in AI] availability check failed:', e.message);
            }
          }

          // 7. 根据 diagnosis 给出精准错误
          if (diagnosis === 'after-download' || diagnosis === 'downloadable') {
            return {
              error: '离线翻译语言包未安装（' + sourceLang + ' → ' + targetLang + '）。请在扩展设置页点击「安装语言包」下载。\n\n' +
                     '或直接访问：chrome://on-device-translation-internals/'
            };
          }
          if (diagnosis === 'unavailable') {
            return {
              error: '语言对 (' + sourceLang + ' → ' + targetLang + ') 暂不支持离线翻译'
            };
          }

          // readily / available / unknown / check_failed → 输出完整诊断报告
          return {
            error: BuiltInAICore.formatDiagnosticError(createErr, diagnosis, sourceLang, targetLang)
          };
        } catch (error) {
          console.error('[Built-in AI] Translation error:', error);
          return { error: '翻译失败：' + (error.message || '未知错误') };
        }
      })();
    })();
  }

  window.__aiTranslatorBuiltIn = aiBuiltInTranslate;
})();
