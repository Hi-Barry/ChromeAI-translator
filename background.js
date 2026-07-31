/**
 * Background Service Worker - 处理翻译API调用
 * 支持两种翻译模式：
 *   1. Chrome 内置离线 AI 翻译（通过注入页面主世界访问 Translator API）
 *   2. OpenAI 兼容远程 API 翻译（LLM）
 */

// 加载共享配置模块
// 用 chrome.runtime.getURL 获取绝对路径，避免相对路径在某些情况下加载失败
importScripts(chrome.runtime.getURL('config.js'));

/**
 * 验证URL格式
 */
function isValidUrl(urlString) {
  try {
    const url = new URL(urlString);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 使用流式请求翻译（适用于思考模型开启思考模式时，避免超时）
 * 解析 SSE (Server-Sent Events) 格式，只提取 content，忽略 reasoning_content
 */
async function translateWithStreaming(url, headers, requestBody, maxTimeout = 120000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), maxTimeout);

  try {
    const streamingBody = { ...requestBody, stream: true };

    console.log('[AI Translator] Streaming request:', {
      url,
      model: requestBody.model
    });

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(streamingBody),
      signal: controller.signal
    });

    if (!response.ok) {
      clearTimeout(timeoutId);
      let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
      try {
        const errorData = await response.json();
        if (errorData.error) {
          errorMessage = errorData.error.message || errorData.error.code || JSON.stringify(errorData.error);
        } else if (errorData.message) {
          errorMessage = errorData.message;
        }
      } catch (e) {
        // 无法解析错误响应体，使用默认消息
      }
      throw new Error(errorMessage);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let streamDone = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // 保留可能不完整的最后一行

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data: ')) continue;

        const data = trimmed.substring(6);
        if (data === '[DONE]') {
          // 必须跳出外层 while，否则后续 keep-alive 行会让循环继续读
          streamDone = true;
          break;
        }

        try {
          const json = JSON.parse(data);
          const delta = json.choices?.[0]?.delta;
          if (delta?.content) {
            content += delta.content;
          }
          // 忽略 delta.reasoning_content（思考过程，翻译不需要）
        } catch (e) {
          // 跳过无法解析的 SSE 数据行
        }
      }
      if (streamDone) break;
    }

    // 主动取消读取（若服务器未正常关闭流）
    if (streamDone) {
      try { await reader.cancel(); } catch (e) { /* ignore */ }
    }

    clearTimeout(timeoutId);

    if (!content || content.trim() === '') {
      throw new Error('翻译结果为空');
    }

    return content.trim();
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === 'AbortError') {
      throw new Error(getFriendlyErrorMessage(error));
    }
    throw error;
  }
}

/**
 * 调用远程 LLM API 进行翻译
 * 兼容 OpenAI API 格式及 SiliconFlow 等第三方服务
 */
async function translateWithAPI(text, config) {
  const { apiKey, apiBaseUrl, model, customModel, targetLanguage, systemPrompt, disableThinking } = config;

  if (!apiKey) {
    throw new Error('API密钥未设置，请在扩展设置中配置');
  }

  // 验证apiBaseUrl格式
  if (!isValidUrl(apiBaseUrl)) {
    throw new Error('API Base URL 格式无效');
  }

  // 处理自定义模型：如果 model 是 'custom'，使用 customModel 的值
  const actualModel = model === 'custom' ? customModel : model;
  
  if (!actualModel) {
    throw new Error('模型未设置，请选择模型或输入自定义模型ID');
  }

  // 构建系统提示词
  let finalSystemPrompt = systemPrompt.includes('目标语言') || systemPrompt.includes('target language')
    ? systemPrompt
    : `${systemPrompt}\n目标语言：${targetLanguage}`;

  // 强制保留段落结构：老用户 storage 里可能存着旧默认提示词，不能只靠改 DEFAULT_CONFIG
  if (!finalSystemPrompt.includes('段落结构') && !finalSystemPrompt.includes('换行')) {
    finalSystemPrompt += '\n保留原文的段落结构和换行。';
  }

  // 检测供应商和模型能力
  const provider = detectProvider(apiBaseUrl);
  const isThinkingModel = modelSupportsThinking(actualModel);
  // 思考模型且未关闭思考模式时，模型会输出大量 reasoning_content，容易超时，需用流式请求
  const needsStreaming = isThinkingModel && !disableThinking;

  // 构建请求体（最简格式，兼容各种供应商）
  const requestBody = {
    model: actualModel,
    messages: [
      {
        role: 'system',
        content: finalSystemPrompt
      },
      {
        role: 'user',
        content: text
      }
    ]
  };

  // 根据供应商和模型能力添加思考模式参数
  if (isThinkingModel) {
    if (disableThinking) {
      // OpenAI 兼容端点（/chat/completions）的通用字段
      // Anthropic 的 OpenAI 兼容层也接受此字段；原生 /v1/messages 的 thinking 字段
      // 不适用于本扩展（我们始终走 OpenAI 兼容路径），故不再尝试
      requestBody.enable_thinking = false;
      console.log(`[AI Translator] Thinking mode disabled for ${actualModel} (provider: ${provider})`);
    } else if (provider === 'siliconflow') {
      // SiliconFlow 需要显式开启思考模式才会输出 reasoning_content
      requestBody.enable_thinking = true;
      console.log(`[AI Translator] Thinking mode enabled for ${actualModel} (streaming)`);
    }
  }

  const url = `${apiBaseUrl}/chat/completions`;
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`
  };

  // 思考模型开启思考模式时，使用流式请求避免超时
  if (needsStreaming) {
    // 流式路径加重试（与非流式路径对齐）：思考模型遇到瞬时网络抖动直接失败体验最差
    const STREAM_MAX_RETRIES = 2;
    let streamLastErr = null;
    for (let attempt = 0; attempt <= STREAM_MAX_RETRIES; attempt++) {
      if (attempt > 0) {
        const delay = attempt * 1000;
        console.log(`[AI Translator] Streaming retry attempt ${attempt}/${STREAM_MAX_RETRIES}, waiting ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
      try {
        return await translateWithStreaming(url, headers, requestBody);
      } catch (error) {
        streamLastErr = error;
        // HTTP 错误（4xx/5xx）不重试，与非流式路径一致
        if (error.message && error.message.startsWith('HTTP')) {
          throw new Error(getFriendlyErrorMessage(error));
        }
        console.error(`[AI Translator] Streaming error (attempt ${attempt + 1}/${STREAM_MAX_RETRIES + 1}):`, error.message);
      }
    }
    throw new Error(getFriendlyErrorMessage(streamLastErr));
  }

  // ==================== 非流式请求路径 ====================
  const maxRetries = 2;
  let lastError = null;
  const timeout = isThinkingModel ? 60000 : 30000;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      const delay = attempt * 1000;
      console.log(`[AI Translator] Retry attempt ${attempt}/${maxRetries}, waiting ${delay}ms...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
      console.log('[AI Translator] Request:', {
        url,
        model: actualModel,
        textLength: text.length,
        attempt: attempt + 1,
        streaming: false
      });

      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      const responseText = await response.text();
      console.log('[AI Translator] Raw response:', responseText);

      if (!response.ok) {
        let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
        try {
          const errorData = JSON.parse(responseText);
          if (errorData.error) {
            errorMessage = errorData.error.message || errorData.error.code || JSON.stringify(errorData.error);
          } else if (errorData.message) {
            errorMessage = errorData.message;
          }
        } catch (e) {
          if (responseText) {
            errorMessage = responseText.substring(0, 200);
          }
        }
        throw new Error(errorMessage);
      }

      let data;
      try {
        data = JSON.parse(responseText);
      } catch (e) {
        throw new Error('无法解析API响应: ' + responseText.substring(0, 100));
      }
      
      if (!data.choices || !data.choices[0] || !data.choices[0].message) {
        console.error('[AI Translator] Invalid response structure:', data);
        throw new Error('API响应格式无效');
      }

      const translation = data.choices[0].message.content;
      if (!translation || translation.trim() === '') {
        throw new Error('翻译结果为空');
      }

      return translation.trim();
    } catch (error) {
      clearTimeout(timeoutId);

      if (error.name === 'AbortError') {
        throw new Error(getFriendlyErrorMessage(error));
      }

      if (error.message.startsWith('HTTP')) {
        throw new Error(getFriendlyErrorMessage(error));
      }

      lastError = error;
      console.error(`[AI Translator] Network error (attempt ${attempt + 1}/${maxRetries + 1}):`, error.message);
    }
  }

  console.error('[AI Translator] All retries failed:', lastError);
  throw new Error(getFriendlyErrorMessage(lastError));
}

// ==================== Chrome 内置离线 AI 翻译 ====================

/**
 * 使用 Chrome 内置 AI 进行离线翻译
 * 
 * 通过 chrome.scripting.executeScript 将翻译逻辑注入到页面的 MAIN world 中执行，
 * 因为 Translator API 仅在页面主世界（window 对象上）可用，
 * 在 Service Worker 和 isolated content script 中不可用。
 * 
 * @param {string} text - 要翻译的文本
 * @param {string} targetLanguage - 目标语言代码（如 'zh-CN', 'en'）
 * @param {number} tabId - 当前活动标签页 ID
 * @returns {Promise<string>} 翻译后的文本
 */
async function translateWithBuiltInAI(text, targetLanguage, tabId) {
  if (!text || text.trim() === '') {
    throw new Error('翻译文本不能为空');
  }

  if (!tabId) {
    throw new Error('无法获取当前页面，请重试');
  }

  const targetLang = mapToBuiltInAILanguage(targetLanguage);

  console.log('[AI Translator] Built-in AI translation request:', {
    textLength: text.length,
    targetLanguage: targetLang
  });

  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript(
      {
        target: { tabId },
        world: 'MAIN', // 必须在页面主世界中执行，才能访问 window.Translator
        func: injectBuiltInTranslate,
        args: [text, targetLang]
      },
      (results) => {
        // 优先检查 chrome.runtime.lastError（注入失败：tab 不存在、被 chrome:// 拒绝等）
        if (chrome.runtime.lastError) {
          console.error('[AI Translator] executeScript error:', chrome.runtime.lastError);
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }

        // 其次检查 results 本身是否有效（防御性编程）
        if (!results || !results.length) {
          console.error('[AI Translator] executeScript returned no results');
          reject(new Error('注入脚本无返回值，可能页面不允许注入'));
          return;
        }

        const result = results[0].result;
        if (result?.error) {
          reject(new Error(result.error));
          return;
        }

        if (!result?.translation) {
          reject(new Error(BUILTIN_AI_ERRORS.EMPTY_RESULT));
          return;
        }

        resolve(result.translation);
      }
    );
  });
}

/**
 * 注入到页面主世界执行的翻译函数
 * 
 * 重要：此函数会被序列化后注入到页面中执行，必须完全自包含，
 * 不能引用任何外部变量、闭包或扩展 API。
 * 
 * 支持两种 API 命名空间：
 *   - window.Translator（Chrome 138+ 正式 API）
 *   - window.ai.translator（Chrome 131-137 实验阶段）
 * 
 * @param {string} text - 要翻译的文本
 * @param {string} targetLang - BCP 47 目标语言码（如 'zh', 'en'）
 * @returns {{translation?: string, error?: string}}
 */
function injectBuiltInTranslate(text, targetLang) {
  // 内置超时常量（自包含，不依赖 config.js 的导出）
  var TIMEOUTS = {
    DETECTOR_CREATE: 5000,       // LanguageDetector 初始化超时
    DETECTOR_DETECT: 3000,       // 语言检测超时
    TRANSLATOR_CREATE: 30000,    // Translator 初始化超时
    TRANSLATOR_EXECUTE: 30000,   // 翻译执行超时
    AVAILABILITY_CHECK: 5000     // availability 检查超时
  };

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

  // 带超时的 Promise 包装
  function withTimeout(promise, ms, errorMessage) {
    return Promise.race([
      promise,
      new Promise(function (_, reject) {
        setTimeout(function () { reject(new Error(errorMessage)); }, ms);
      })
    ]);
  }

  /**
   * 检测源语言。优先用 LanguageDetector，失败回退 'en'。
   * 'en' 兜底原因：用户翻译场景中英文最常见，且 en→X 是支持最全的语言对。
   * @returns {Promise<{sourceLang: string, detected: boolean, error?: string}>}
   */
  async function detectSourceLanguage() {
    var DetectorAPI = getDetectorAPI();
    if (!DetectorAPI) {
      // 旧版 Chrome 无 LanguageDetector，回退 'en'
      return { sourceLang: 'en', detected: false };
    }
    try {
      var detector = await withTimeout(
        DetectorAPI.create(),
        TIMEOUTS.DETECTOR_CREATE,
        '语言检测器初始化超时'
      );
      var results = await withTimeout(
        detector.detect(text),
        TIMEOUTS.DETECTOR_DETECT,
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
   * 格式化错误信息为人类可读的诊断报告
   * @param {Error} err - create() 抛出的原始错误
   * @param {string} diagnosis - availability 返回的诊断值
   * @param {string} sourceLang - 检测到的源语言
   * @returns {string} 格式化的错误消息
   */
  function formatDiagnosticError(err, diagnosis, sourceLang) {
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
        var detectResult = await detectSourceLanguage();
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
          translator = await withTimeout(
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
            var lineResult = await withTimeout(
              translator.translate(line),
              TIMEOUTS.TRANSLATOR_EXECUTE,
              '翻译执行超时（' + (TIMEOUTS.TRANSLATOR_EXECUTE / 1000) + '秒）'
            );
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
            diagnosis = await withTimeout(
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
          error: formatDiagnosticError(createErr, diagnosis, sourceLang)
        };
      } catch (error) {
        console.error('[Built-in AI] Translation error:', error);
        return { error: '翻译失败：' + (error.message || '未知错误') };
      }
    })();
  })();
}

// ==================== 图片翻译（多模态 LLM）====================

/**
 * 调用多模态 LLM API 进行图片 OCR + 翻译
 * 兼容 OpenAI Vision API 格式（GPT-4o / Qwen-VL / SiliconFlow 多模态等）
 *
 * @param {string} imageBase64 - base64 编码的 JPEG 图片（不含 data:image/jpeg;base64, 前缀）
 * @param {Object} config - 用户配置（含 imageApiKey/imageApiBaseUrl/imageModel 等）
 * @returns {Promise<string>} 翻译后的文本
 */
async function translateWithImageAPI(imageBase64, config) {
  const { imageApiKey, imageApiBaseUrl, imageModel, imageCustomModel, targetLanguage, imageSystemPrompt } = config;

  if (!imageApiKey) {
    throw new Error('图片翻译 API 密钥未设置，请在扩展设置中配置');
  }

  if (!isValidUrl(imageApiBaseUrl)) {
    throw new Error('图片翻译 API Base URL 格式无效');
  }

  // 处理自定义模型
  const actualModel = imageModel === 'custom' ? imageCustomModel : imageModel;
  if (!actualModel) {
    throw new Error('图片翻译模型未设置，请选择模型或输入自定义模型 ID');
  }

  // 构建系统提示词
  const finalSystemPrompt = imageSystemPrompt.includes('目标语言') || imageSystemPrompt.includes('target language')
    ? imageSystemPrompt
    : `${imageSystemPrompt}\n目标语言：${targetLanguage}`;

  const url = `${imageApiBaseUrl}/chat/completions`;
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${imageApiKey}`
  };

  // OpenAI Vision 格式：messages 中 content 为数组，含 text + image_url
  const requestBody = {
    model: actualModel,
    messages: [
      {
        role: 'system',
        content: finalSystemPrompt
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '请识别图片中的文字并翻译。' },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageBase64}` } }
        ]
      }
    ],
    max_tokens: 2000,
    // 关闭思考模式：图片翻译不需要推理过程，关闭可大幅加速响应
    // 兼容多供应商参数名：
    //   - Qwen/DashScope: enable_thinking
    //   - Kimi/Moonshot: enable_thinking (兼容)
    //   - DeepSeek: enable_thinking
    //   - 通用: thinking
    enable_thinking: false,
    thinking: { type: 'disabled' }
  };

  // 检测供应商，对 Qwen 系列额外支持 enable_thinking（DashScope 原生参数）
  const provider = detectProvider(imageApiBaseUrl);
  if (provider === 'openai-compatible') {
    // 检查是否为 DashScope（阿里云通义千问）
    if (imageApiBaseUrl.toLowerCase().includes('dashscope')) {
      // DashScope 已通过上面的 enable_thinking:false 覆盖
    }
  }

  console.log('[AI Translator] Image translation request:', {
    url,
    model: actualModel,
    provider,
    imageBase64Length: imageBase64.length,
    targetLanguage,
    thinkingDisabled: true
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 60000); // 图片翻译给 60s 超时

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    const responseText = await response.text();
    console.log('[AI Translator] Image translation raw response:', responseText.substring(0, 500));

    if (!response.ok) {
      let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
      try {
        const errorData = JSON.parse(responseText);
        if (errorData.error) {
          errorMessage = errorData.error.message || errorData.error.code || JSON.stringify(errorData.error);
        } else if (errorData.message) {
          errorMessage = errorData.message;
        }
      } catch (e) {
        if (responseText) {
          errorMessage = responseText.substring(0, 200);
        }
      }
      throw new Error(errorMessage);
    }

    let data;
    try {
      data = JSON.parse(responseText);
    } catch (e) {
      throw new Error('无法解析图片翻译 API 响应: ' + responseText.substring(0, 100));
    }

    if (!data.choices || !data.choices[0] || !data.choices[0].message) {
      console.error('[AI Translator] Invalid image response structure:', data);
      throw new Error('图片翻译 API 响应格式无效');
    }

    const translation = data.choices[0].message.content;
    if (!translation || translation.trim() === '') {
      throw new Error('图片翻译结果为空，可能图片中无可识别文字');
    }

    return translation.trim();
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === 'AbortError') {
      throw new Error(getFriendlyErrorMessage(error));
    }
    throw error;
  }
}

// ==================== 测试连接 ====================

/**
 * 测试 API 连接（仅适用于远程 LLM 模式）
 */
async function testConnection(config) {
  const { apiKey, apiBaseUrl } = config;
  
  if (!apiKey) {
    throw new Error('API密钥未设置');
  }
  
  if (!isValidUrl(apiBaseUrl)) {
    throw new Error('API Base URL 格式无效');
  }
  
  const url = `${apiBaseUrl}/models`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);
  
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiKey}`
      },
      signal: controller.signal
    });
    
    clearTimeout(timeoutId);
    
    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: { message: response.statusText } }));
      throw new Error(error.error?.message || `HTTP ${response.status}`);
    }
    
    return { success: true, message: '连接成功' };
  } catch (error) {
    clearTimeout(timeoutId);
    throw new Error(getFriendlyErrorMessage(error));
  }
}

// ==================== 消息监听 ====================

// 监听来自 content script 或 options 页面的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'translate') {
    const tabId = sender.tab?.id;
    handleTranslation(request.text, tabId)
      .then(result => sendResponse({
        success: true,
        translation: result.translation,
        mode: result.mode
      }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // 保持消息通道开放
  }

  if (request.action === 'translate-image') {
    // 图片翻译：调用多模态 LLM 进行 OCR + 翻译
    handleImageTranslation(request.imageBase64)
      .then(result => sendResponse({
        success: true,
        translation: result.translation,
        mode: 'image'
      }))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === 'capture-tab') {
    // 截取当前活动标签页的可见视口（用于普通网页的图片选区翻译）
    // content script 无权调用 chrome.tabs.captureVisibleTab，必须由 background 代劳
    try {
      chrome.tabs.captureVisibleTab(sender.tab?.windowId, { format: 'png' }, function (dataUrl) {
        if (chrome.runtime.lastError) {
          console.error('[AI Translator] captureVisibleTab error:', chrome.runtime.lastError);
          sendResponse({ success: false, error: chrome.runtime.lastError.message });
          return;
        }
        sendResponse({ success: true, dataUrl: dataUrl });
      });
    } catch (e) {
      sendResponse({ success: false, error: e.message });
    }
    return true;
  }

  if (request.action === 'testConnection') {
    testConnection(request.config)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }


  if (request.action === 'update-watermark-menu') {
    chrome.contextMenus.update('pdf-toggle-watermark', {
      title: request.watermarkActive ? '🔓 还原水印' : '🔒 PDF 去水印'
    });
  }
});

/**
 * 处理图片翻译请求
 * 调用多模态 LLM 进行 OCR + 翻译
 */
async function handleImageTranslation(imageBase64) {
  const config = await loadConfig();

  console.log('[AI Translator] Image translation request:', {
    imageBase64Length: imageBase64.length,
    imageModel: config.imageModel,
    hasImageApiKey: !!(config.imageApiKey && config.imageApiKey.trim() !== '')
  });

  if (!config.imageApiKey || config.imageApiKey.trim() === '') {
    throw new Error('图片翻译 API 密钥未设置，请在扩展设置中配置「图片翻译模型」');
  }

  const translation = await translateWithImageAPI(imageBase64, config);
  return { translation, mode: 'image' };
}

/**
 * 处理翻译请求
 * 根据实际生效的翻译模式路由到 Chrome 内置 AI 或远程 LLM
 * 返回 { translation, mode } 以便下游（如 content.js 缓存）区分模式
 */
async function handleTranslation(text, tabId) {
  const config = await loadConfig();
  const effectiveMode = getEffectiveMode(config);

  console.log('[AI Translator] Translation request:', {
    textLength: text.length,
    effectiveMode,
    userMode: config.translationMode,
    hasApiKey: !!(config.apiKey && config.apiKey.trim() !== ''),
    tabId
  });

  // 内置 AI 翻译需要 inject 到页面 MAIN world
  // 侧边栏/设置页来的请求无 tabId，PDF viewer 等 extension 页面被拒绝注入
  if (effectiveMode === TRANSLATION_MODE.LOCAL) {
    if (!tabId || await tabIdIsExtensionPage(tabId)) {
      var candidates = await findInjectableTab(tabId);
      tabId = candidates.length > 0 ? candidates[0] : null;
    } else {
      // 原始 tabId 可用，仍用它
      var candidates = [tabId];
    }

    if (!tabId) {
      // 仍无可用页面
      if (config.apiKey && config.apiKey.trim() !== '') {
        console.log('[AI Translator] 无可用页面注入，降级到远程 API');
        const translation = await translateWithAPI(text, config);
        return { translation, mode: TRANSLATION_MODE.REMOTE };
      }
      throw new Error('\u6CA1\u6709\u53EF\u7528\u7684\u666E\u901A\u7F51\u9875\u6765\u6267\u884C\u79BB\u7EBFAI\u7FFB\u8BD1\uFF0C\u8BF7\u6253\u5F00\u4E00\u4E2A\u7F51\u9875\u540E\u91CD\u8BD5\uFF0C\u6216\u5207\u6362\u5230\u8FDC\u7A0B\u7FFB\u8BD1\u6A21\u5F0F');
    }

    // 逐一尝试候选标签页，直到成功或全部失败
    var lastError = null;
    for (var i = 0; i < candidates.length; i++) {
      var candidate = (i === 0) ? tabId : candidates[i];
      try {
        const translation = await translateWithBuiltInAI(text, config.targetLanguage, candidate);
        return { translation, mode: effectiveMode };
      } catch (err) {
        lastError = err;
        // 预期的注入失败：扩展页面 / 错误页，继续尝试下一个
        if (err.message && (
          err.message.indexOf('Cannot access contents') !== -1 ||
          err.message.indexOf('Frame with ID 0') !== -1
        )) {
          console.log('[AI Translator] 标签页', candidate, '不可注入:', err.message.substring(0, 60));
          continue;
        }
        // 非预期错误（API 不可用等），不再重试
        throw err;
      }
    }

    // 全部候选都失败，有 Key 则降级
    if (config.apiKey && config.apiKey.trim() !== '') {
      console.log('[AI Translator] 无可注入标签页，降级到远程 API');
      const translation = await translateWithAPI(text, config);
      return { translation, mode: TRANSLATION_MODE.REMOTE };
    }
    throw lastError || new Error('\u6CA1\u6709\u53EF\u7528\u7684\u666E\u901A\u7F51\u9875\u6765\u6267\u884C\u79BB\u7EBFAI\u7FFB\u8BD1');
  }
  const translation = await translateWithAPI(text, config);
  return { translation, mode: effectiveMode };
}
/**
 * 查找可用于注入 MAIN world 的普通网页标签页列表
 * 返回所有可用的候选 tabId 数组（按标签页 ID 排序），排除 excludeTabId
 */
async function findInjectableTab(excludeTabId) {
  var allTabs = await chrome.tabs.query({});
  var candidates = [];
  for (var i = 0; i < allTabs.length; i++) {
    var t = allTabs[i];
    if (t.id && t.id !== excludeTabId && t.url && t.url.startsWith('http') &&
        !t.url.startsWith('chrome-extension://') && !t.url.startsWith('chrome://')) {
      candidates.push(t.id);
    }
  }
  // 按 ID 稳定排序，行为可预测
  candidates.sort(function(a, b) { return a - b; });
  if (candidates.length > 0) {
    console.log('[AI Translator] 找到', candidates.length, '个可注入标签页:', candidates);
  }
  return candidates;
}

/**
 * 检查 tabId 是否对应 chrome-extension:// 页面（不可注入）
 */
async function tabIdIsExtensionPage(tabId) {
  if (!tabId) return false;
  try {
    var tab = await chrome.tabs.get(tabId);
    return tab && tab.url && (tab.url.startsWith('chrome-extension://') || tab.url.startsWith('chrome://'));
  } catch (e) {
    return false;
  }
}

// ==================== 右键菜单 ====================

/**
 * 向指定标签页发送“触发类”消息。
 *
 * 关键点：chrome.tabs.sendMessage 只能投递到该 tab 内注入的 content script。
 * PDF viewer（chrome-extension://.../pdf-viewer.html）里没有 content script
 * （manifest 的 content_scripts 不匹配 chrome-extension:// 协议），
 * 页面里的 content.js / page-translate.js / image-translate.js 是通过
 * <script> 标签加载的“扩展页面脚本”，它们能收到 chrome.runtime.onMessage，
 * 但收不到 tabs.sendMessage——调用会以 "Could not establish connection.
 * Receiving end does not exist." 失败。
 *
 * 因此对 chrome-extension:// 页面改用 chrome.runtime.sendMessage（广播给本
 * 扩展所有上下文，含扩展页面），并附带 _targetTabId；接收方在 onMessage 里
 * 用 chrome.tabs.getCurrent() 核对，避免多个 viewer 页同时响应。
 */
function sendTabTrigger(tab, message) {
  if (!tab || !tab.id) {
    return Promise.reject(new Error('No tab'));
  }
  const isExtPage = typeof tab.url === 'string' &&
    tab.url.startsWith('chrome-extension://');
  console.log('[AI Translator] sendTabTrigger:', {
    action: message.action,
    tabId: tab.id,
    isExtPage: isExtPage,
    tabUrl: tab.url
  });
  if (isExtPage) {
    // 扩展页面：走 runtime 广播。background 自身不会收到自己发的消息。
    return chrome.runtime.sendMessage(
      Object.assign({}, message, { _targetTabId: tab.id })
    );
  }
  return chrome.tabs.sendMessage(tab.id, message);
}

/**
 * 创建右键菜单
 * 抽成函数，便于 onInstalled 和 service worker 启动时都能调用，
 * 防止某些情况下 onInstalled 未触发或菜单丢失
 */
function createContextMenus() {
  // 先清空再创建，避免重复 ID 报错（开发期 reload 场景）
  chrome.contextMenus.removeAll(function () {
    // 选区翻译：进入 picker 模式（在页面上点选区块翻译）
    chrome.contextMenus.create({
      id: 'translate-page',
      title: '🌐 选区翻译',
      contexts: ['page']
    });
    // 翻译选中内容：选中文本后右键直接翻译，弹出翻译弹窗
    chrome.contextMenus.create({
      id: 'translate-selection',
      title: '📝 翻译选中内容',
      contexts: ['selection']
    });
    // 图片选区翻译：进入截图选区模式（用于扫描件 PDF / 图片 OCR 翻译）
    chrome.contextMenus.create({
      id: 'translate-image',
      title: '🖼️ 图片选区翻译',
      contexts: ['page']
    });
    // 用 PDF 翻译器打开：右键链接或当前页打开 PDF
    chrome.contextMenus.create({
      id: 'open-pdf-translator',
      title: '📄 用 PDF 翻译器打开',
      contexts: ['page', 'link'],
      documentUrlPatterns: ['<all_urls>']
    });
    // PDF 去水印（仅 PDF 查看器页面生效，其他页面静默忽略）
    chrome.contextMenus.create({
      id: 'pdf-toggle-watermark',
      title: '🔒 PDF 去水印',
      contexts: ['all']
    });
  });
}

// 扩展安装/更新时创建菜单
chrome.runtime.onInstalled.addListener(createContextMenus);

// 浏览器启动时也创建菜单（防止 onInstalled 后菜单被清除）
chrome.runtime.onStartup?.addListener(createContextMenus);

// service worker 启动时也确保菜单存在（createContextMenus 内部会先 removeAll）
// 防止 onInstalled 未触发（如 service worker 被唤醒但 onInstalled 已错过）导致菜单丢失
// 注意：service worker 每次唤醒都会执行此行，但 removeAll+create 是幂等的
createContextMenus();

// ==================== 侧边栏 ====================
// 点击扩展图标打开侧边栏
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(function (e) {
  console.warn('[AI Translator] 侧边栏初始化失败:', e);
});

chrome.contextMenus.onClicked.addListener(function (info, tab) {
  if (info.menuItemId === 'translate-page' && tab && tab.id) {
    sendTabTrigger(tab, { action: 'trigger-page-translate' }).catch(function (e) {
      console.warn('[AI Translator] Failed to send trigger-page-translate:', e);
    });
  }
  if (info.menuItemId === 'translate-selection' && tab && tab.id) {
    // 选中文本后右键翻译：复用 content.js 的 trigger-translation 消息
    // content.js 会读取 window.getSelection() 并弹出翻译弹窗
    sendTabTrigger(tab, { action: 'trigger-translation' }).catch(function (e) {
      console.warn('[AI Translator] Failed to send trigger-translation:', e);
    });
  }
  if (info.menuItemId === 'translate-image' && tab && tab.id) {
    // 图片选区翻译：进入截图选区模式
    sendTabTrigger(tab, { action: 'trigger-image-translate' }).catch(function (e) {
      console.warn('[AI Translator] Failed to send trigger-image-translate:', e);
    });
  }
  if (info.menuItemId === 'open-pdf-translator') {
    // link 上下文优先用链接 URL，否则用当前页 URL
    const targetUrl = info.linkUrl || (tab && tab.url);
    if (targetUrl) {
      openPdfViewer(targetUrl);
    }
  }
  if (info.menuItemId === 'pdf-toggle-watermark' && tab && tab.id) {
    // 只在 PDF 查看器页面执行，其他页面静默忽略
    if (!tab.url || !tab.url.includes('pdf-viewer.html')) return;
    chrome.runtime.sendMessage({
      action: 'toggle-watermark',
      _targetTabId: tab.id
    });
  }
});

// ==================== PDF 自动拦截 ====================

function openPdfViewer(pdfUrl) {
  const viewerUrl = chrome.runtime.getURL('pdf-viewer.html') + '?file=' + encodeURIComponent(pdfUrl);
  chrome.tabs.create({ url: viewerUrl });
}

// 判断 URL 是否可能是 PDF（按后缀，不加权限）
function looksLikePdf(url) {
  try {
    const u = new URL(url);
    // 排除扩展自身页面
    if (u.protocol === 'chrome-extension:') return false;
    // 支持 http/https/file 三种协议
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:') return false;
    // 剥离查询参数和锚点后判断后缀
    const path = u.pathname.toLowerCase();
    return path.endsWith('.pdf');
  } catch {
    return false;
  }
}

/**
 * PDF 拦截去重：记录最近 5s 内已重定向过的 tabId，
 * 避免 tabs.onUpdated / webNavigation.onBeforeNavigate / webRequest.onHeadersReceived
 * 三个监听器对同一 PDF 触发多次 chrome.tabs.update（重复历史条目 + 网络浪费）
 */
const recentRedirects = new Map(); // tabId → timestamp
const REDIRECT_DEDUP_WINDOW_MS = 5000;

function shouldSkipRedirect(tabId) {
  const now = Date.now();
  const last = recentRedirects.get(tabId);
  if (last && (now - last) < REDIRECT_DEDUP_WINDOW_MS) {
    return true; // 在去重窗口内，跳过
  }
  recentRedirects.set(tabId, now);
  // 顺便清理过期条目，避免 Map 无限增长
  if (recentRedirects.size > 100) {
    for (const [id, ts] of recentRedirects) {
      if (now - ts > REDIRECT_DEDUP_WINDOW_MS) recentRedirects.delete(id);
    }
  }
  return false;
}

function redirectToViewer(tabId, pdfUrl) {
  if (shouldSkipRedirect(tabId)) return;
  const viewerUrl = chrome.runtime.getURL('pdf-viewer.html') + '?file=' + encodeURIComponent(pdfUrl);
  chrome.tabs.update(tabId, { url: viewerUrl });
}

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
  // 只在 URL 真正变化时处理（避免标题/loading 状态等无关变化触发检查）
  if (!changeInfo.url) return;
  const url = changeInfo.url;
  // 排除已是 viewer 页
  if (url.startsWith(chrome.runtime.getURL(''))) return;
  if (!looksLikePdf(url)) return;

  // 读取是否开启自动拦截
  chrome.storage.sync.get({ autoInterceptPdf: true }, function (config) {
    if (!config.autoInterceptPdf) return;
    redirectToViewer(tabId, url);
  });
});

// 导航前按后缀拦截 PDF（覆盖 file:// 拖拽/打开等场景）
chrome.webNavigation.onBeforeNavigate.addListener(function (details) {
  if (details.frameId !== 0) return;
  const url = details.url;
  if (!url) return;
  if (url.startsWith(chrome.runtime.getURL(''))) return;
  if (!looksLikePdf(url)) return;

  chrome.storage.sync.get({ autoInterceptPdf: true }, function (config) {
    if (!config.autoInterceptPdf) return;
    redirectToViewer(details.tabId, url);
  });
});

// 按响应头 Content-Type 拦截 PDF（URL 可以没有 .pdf 后缀）
chrome.webRequest.onHeadersReceived.addListener(
  function (details) {
    if (details.type !== 'main_frame') return;
    if (!details.tabId || details.tabId < 0) return;
    // 排除扩展自身页面/请求
    if (details.url.startsWith(chrome.runtime.getURL(''))) return;

    const contentTypeHeader = details.responseHeaders.find(
      function (h) { return h.name.toLowerCase() === 'content-type'; }
    );
    if (!contentTypeHeader) return;
    const contentType = contentTypeHeader.value.toLowerCase();
    if (!contentType.includes('application/pdf')) return;

    chrome.storage.sync.get({ autoInterceptPdf: true }, function (config) {
      if (!config.autoInterceptPdf) return;

      chrome.tabs.get(details.tabId, function (tab) {
        if (chrome.runtime.lastError || !tab) return;
        // 已经是 viewer 页就不重复跳转
        if (tab.url && tab.url.startsWith(chrome.runtime.getURL(''))) return;
        redirectToViewer(details.tabId, details.url);
      });
    });
  },
  { urls: ['<all_urls>', 'file://*/*'] },
  ['responseHeaders']
);

// ==================== 快捷键 ====================

// 监听快捷键命令
chrome.commands.onCommand.addListener(async (command) => {
  try {
    // 获取当前活动标签页
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return;

    if (command === 'toggle-translation') {
      // 进入选区翻译模式（与右键菜单「选区翻译」一致）
      sendTabTrigger(tab, { action: 'trigger-page-translate' }).catch(function () {
        // 页面可能没有加载 page-translate.js，静默失败
      });
    } else if (command === 'toggle-image-translate') {
      // 进入图片选区翻译模式（与右键菜单「图片选区翻译」一致）
      sendTabTrigger(tab, { action: 'trigger-image-translate' }).catch(function () {
        // 页面可能没有加载 image-translate.js，静默失败
      });
    }
  } catch (error) {
    console.error('[AI Translator] Command handler error:', error);
  }
});
