/**
 * Background Service Worker - 处理翻译API调用
 * 支持两种翻译模式：
 *   1. Chrome 内置离线 AI 翻译（通过注入页面主世界访问 Translator API）
 *   2. OpenAI 兼容远程 API 翻译（LLM）
 */

// 加载共享配置与工具模块
// 用 chrome.runtime.getURL 获取绝对路径，避免相对路径在某些情况下加载失败
importScripts(
  chrome.runtime.getURL('config.js'),
  chrome.runtime.getURL('injectable-tabs.js'),
  chrome.runtime.getURL('builtin-ai-errors.js'),
  chrome.runtime.getURL('remote-assembly.js'),
  chrome.runtime.getURL('sse-parser.js'),
  chrome.runtime.getURL('http-request.js'),
  chrome.runtime.getURL('message-utils.js'),
  chrome.runtime.getURL('stream-channel.js')
);

/** 日志安全摘要：仅保留结构与数量，绝不输出响应正文、模型全文、请求头或密钥 */
function summarizeResponseShape(data) {
  if (data === null) return { responseType: 'null' };
  if (typeof data !== 'object') return { responseType: typeof data };
  return {
    responseType: 'object',
    topLevelKeys: Object.keys(data).slice(0, 10),
    hasChoices: Array.isArray(data.choices),
    choicesCount: Array.isArray(data.choices) ? data.choices.length : 0
  };
}

function safeErrorMessage(error) {
  if (error && error.message) return String(error.message);
  return String(error);
}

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
 * 调用远程 LLM API 进行翻译
 * 兼容 OpenAI API 格式及 SiliconFlow 等第三方服务
 * 请求执行/重试/超时/SSE 流式读取/错误归一全部由 HTTP 深模块（request）负责，
 * 本函数只做参数校验、请求组装与响应提取。
 *
 * handlers（长连接通道传入，可选）：
 *   onDelta(delta)      正文增量（流式时逐片回调）
 *   onReasoning(text)   推理增量（只驱动「思考中 · Ns」计时，原文不外发）
 *   signal              中止信号（长连接断开 / 弹窗关闭 / 预取被取代时触发）
 */
async function translateWithAPI(text, config, handlers) {
  if (!isValidUrl(config.apiBaseUrl)) {
    throw new Error('API Base URL 格式无效');
  }

  // 密钥/模型校验与 URL/headers/请求体/思考参数拼装由组装模块负责（node --test 可测）
  const assembled = RemoteAssembly.buildTextRequest(config, text);
  // 「流式输出」开关（默认开）是第三方代理的逃生门：关闭后请求体带 stream:false，
  // 走普通 JSON 响应 + 一次性渲染（与改造前一致），且不产生任何增量出口。
  // 决定权在组装层（buildTextRequest）一处，这里只消费结果，不覆写请求体。
  const streamEnabled = assembled.needsStreaming;

  debugLog('[AI Translator] Request:', {
    url: assembled.url,
    model: assembled.body.model,
    textLength: text.length,
    streaming: assembled.needsStreaming
  });

  // 请求执行、重试、超时、SSE 流式读取、错误归一全部由 HTTP 深模块负责。
  // 思考模型 reasoning_content 由解析层丢弃（只驱动计时），大段推理流容易超时，故给长预算。
  const onDelta = handlers && typeof handlers.onDelta === 'function' ? handlers.onDelta : null;
  const onReasoning = handlers && typeof handlers.onReasoning === 'function' ? handlers.onReasoning : null;
  const signal = handlers && handlers.signal ? handlers.signal : null;
  const opts = {
    stream: assembled.needsStreaming,
    timeout: assembled.isThinkingModel ? 120000 : 30000,
    retries: 2,
    onDelta: streamEnabled ? onDelta : null,
    onReasoning: streamEnabled ? onReasoning : null,
    signal: signal,
    logger: debugLog
  };

  let translation;
  let format;
  try {
    const streamResult = await request(assembled.url, assembled.headers, assembled.body, opts);
    const data = streamResult.content;
    format = streamResult.format;

    // 流式且确实是 SSE：深模块已累积好译文文本
    const isSseText = assembled.needsStreaming && format === 'sse';
    if (isSseText) {
      translation = data;
    } else {
      // 非流式，或网关无视 stream:true 仍回普通 JSON：同一条提取/校验路径
      if (!data || !data.choices || !data.choices[0] || !data.choices[0].message) {
        debugLog('[AI Translator] Invalid response structure:', summarizeResponseShape(data));
        throw new Error('API响应格式无效');
      }
      translation = data.choices[0].message.content;
      // 网关无视 stream:true 仍回普通 JSON：不推增量、不提示用户（他无从处理），
      // 完成消息整段写一次即为「只渲染一次全量」——不会闪出流式光标，也不会重复播报。
    }

    if (!translation || String(translation).trim() === '') {
      throw new Error(format === 'sse'
        ? '流式响应为空：该模型或网关可能不支持 stream'
        : '翻译结果为空');
    }

    return String(translation).trim();
  } catch (error) {
    // 归一为可展示文案，同时保留结构化字段给上层：
    //  - partial：流式中途失败时已累积的译文（UI 保留已渲染半截，不清屏）
    //  - type/status：按状态码归一化
    //  - cancelled：外部中止（长连接断开/弹窗关闭/预取被取代）→ 静默，不提示用户
    const friendly = new Error(getFriendlyErrorMessage(error));
    const partial = error && typeof error.partial === 'string' ? error.partial : '';
    friendly.partial = partial;
    friendly.type = error && error.type;
    friendly.status = error && error.status;
    friendly.cancelled = !!(error && (error.cancelled || error.type === 'aborted'));
    throw friendly;
  }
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

  debugLog('[AI Translator] Built-in AI translation request:', {
    textLength: text.length,
    targetLanguage: targetLang
  });

  return new Promise((resolve, reject) => {
    // 两段式注入（ScriptInjection 不支持 code）：
    // 1) files 注入核模块与主流程（注册 window.__aiTranslatorBuiltIn）
    // 2) func 携带参数调用翻译
    chrome.scripting.executeScript(
      {
        target: { tabId },
        world: 'MAIN', // 必须在页面主世界中执行，才能访问 window.Translator
        files: ['builtin-ai-core.js', 'builtin-ai-inject.js']
      },
      (injectResults) => {
        if (chrome.runtime.lastError) {
          debugLog('[AI Translator] executeScript inject error:', safeErrorMessage(chrome.runtime.lastError));
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        chrome.scripting.executeScript(
          {
            target: { tabId },
            world: 'MAIN',
            func: callInjectedBuiltIn,
            args: [text, targetLang]
          },
          (results) => {
            // 优先检查 chrome.runtime.lastError（注入失败：tab 不存在、被 chrome:// 拒绝等）
            if (chrome.runtime.lastError) {
              debugLog('[AI Translator] executeScript error:', safeErrorMessage(chrome.runtime.lastError));
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }

            // 其次检查 results 本身是否有效（防御性编程）
            if (!results || !results.length) {
              debugLog('[AI Translator] executeScript returned no results');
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
      }
    );
  });
}

/**
 * 调用 MAIN world 中由 files 注入注册的本地翻译函数（自包含：只引用 window）
 * executeScript 的 ScriptInjection 不支持 code 字符串（Unexpected property: 'code'），
 * 因此主流程/核逻辑经 files 注入（builtin-ai-core.js + builtin-ai-inject.js），
 * 这里仅携带参数做函数调用。
 */
function callInjectedBuiltIn(text, targetLang) {
  if (typeof window.__aiTranslatorBuiltIn !== 'function') {
    return { error: '本地翻译注入未就绪，请重试' };
  }
  return window.__aiTranslatorBuiltIn(text, targetLang);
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
  if (!isValidUrl(config.imageApiBaseUrl)) {
    throw new Error('图片翻译 API Base URL 格式无效');
  }

  // 密钥/模型校验与 URL/headers/请求体（Vision 格式 + 关闭思考模式）拼装由组装模块负责
  const assembled = RemoteAssembly.buildImageRequest(config, imageBase64);

  debugLog('[AI Translator] Image translation request:', {
    url: assembled.url,
    model: assembled.body.model,
    imageBase64Length: imageBase64.length,
    targetLanguage: config.targetLanguage,
    thinkingDisabled: true
  });

  // 请求执行、60s 超时、错误归一由 HTTP 深模块负责（图片翻译不重试：429 也不重试）
  try {
    const { content: data } = await request(assembled.url, assembled.headers, assembled.body, {
      timeout: 60000,
      rateLimitRetries: 0,
      logger: debugLog
    });

    if (!data.choices || !data.choices[0] || !data.choices[0].message) {
      debugLog('[AI Translator] Invalid image response structure:', summarizeResponseShape(data));
      throw new Error('图片翻译 API 响应格式无效');
    }

    const translation = data.choices[0].message.content;
    if (!translation || translation.trim() === '') {
      throw new Error('图片翻译结果为空，可能图片中无可识别文字');
    }

    return translation.trim();
  } catch (error) {
    // 与文本路径一致：统一归一化，同时保留 type/status 供上层判断
    const friendly = new Error(getFriendlyErrorMessage(error));
    friendly.type = error && error.type;
    friendly.status = error && error.status;
    throw friendly;
  }
}

// ==================== 测试连接 ====================

/**
 * 测试 API 连接（仅适用于远程 LLM 模式）
 * 薄适配：参数校验 + 调用 HTTP 深模块，错误归一/超时由深模块负责
 */
async function testConnection(config) {
  const { apiKey, apiBaseUrl } = config;
  
  if (!apiKey) {
    throw new Error('API密钥未设置');
  }
  
  if (!isValidUrl(apiBaseUrl)) {
    throw new Error('API Base URL 格式无效');
  }
  
  const url = RemoteAssembly.buildConnectionUrl(apiBaseUrl);
  
  try {
    await request(url, { 'Authorization': `Bearer ${apiKey}` }, undefined, {
      method: 'GET',
      timeout: 10000,
      logger: debugLog
    });
    return { success: true, message: '连接成功' };
  } catch (error) {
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
          debugLog('[AI Translator] captureVisibleTab error:', safeErrorMessage(chrome.runtime.lastError));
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

// ==================== 流式翻译长连接 ====================
// 内容脚本/侧边栏开一条长连接，按请求标识（requestId）推送「增量 / 完成 / 错误」。
// 上面的一次性消息通道保留：非流式调用方与长连接不可用时的降级路径都走它。
// 请求标识与请求生命周期绑定在 StreamChannel 服务端（在途表按连接隔离）。
const streamServer = StreamChannel.createServer({
  translate: function (text, handlers, port) {
    const tabId = port && port.sender && port.sender.tab ? port.sender.tab.id : undefined;
    return handleTranslation(text, tabId, handlers);
  }
});

chrome.runtime.onConnect.addListener(function (port) {
  if (!port || port.name !== StreamChannel.PORT_NAME) return;
  debugLog('[AI Translator] Stream port connected');
  streamServer.handlePort(port);
});

/**
 * 处理图片翻译请求
 * 调用多模态 LLM 进行 OCR + 翻译
 */
async function handleImageTranslation(imageBase64) {
  const config = await loadConfig();

  debugLog('[AI Translator] Image translation request:', {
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
async function handleTranslation(text, tabId, handlers) {
  const config = await loadConfig();
  const effectiveMode = getEffectiveMode(config);

  debugLog('[AI Translator] Translation request:', {
    textLength: text.length,
    effectiveMode,
    userMode: config.translationMode,
    hasApiKey: !!(config.apiKey && config.apiKey.trim() !== ''),
    tabId
  });

  // 内置 AI 翻译需要 inject 到页面 MAIN world
  // 侧边栏/设置页来的请求无 tabId，PDF viewer 等 extension 页面被拒绝注入
  if (effectiveMode === TRANSLATION_MODE.LOCAL) {
    // 记住调用方最初请求的标签页：后面 tabId 会被候选页覆盖，提示文案需要原始值
    const requestedTabId = tabId;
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
        debugLog('[AI Translator] 无可用页面注入，降级到远程 API');
        const translation = await translateWithAPI(text, config, handlers);
        return { translation, mode: TRANSLATION_MODE.REMOTE };
      }
      // 扩展页面（PDF viewer / 设置页）无法注入 MAIN world，本地离线翻译在这里不可用。
      // 提示要说明"当前页面不支持"，而不是让用户"去打开一个网页"。
      const onExtensionPage = requestedTabId ? await tabIdIsExtensionPage(requestedTabId) : false;
      throw new Error(onExtensionPage
        ? '\u5F53\u524D\u9875\u9762\uFF08\u6269\u5C55\u9875\uFF09\u4E0D\u652F\u6301\u672C\u5730\u79BB\u7EBF\u7FFB\u8BD1\uFF0C\u8BF7\u5728\u8BBE\u7F6E\u4E2D\u914D\u7F6E\u8FDC\u7A0B API\uFF08\u6216\u5148\u6253\u5F00\u4E00\u4E2A\u7F51\u9875\u4F7F\u7528\u672C\u5730\u7FFB\u8BD1\uFF09'
        : '\u6CA1\u6709\u53EF\u7528\u7684\u666E\u901A\u7F51\u9875\u6765\u6267\u884C\u79BB\u7EBFAI\u7FFB\u8BD1\uFF0C\u8BF7\u6253\u5F00\u4E00\u4E2A\u7F51\u9875\u540E\u91CD\u8BD5\uFF0C\u6216\u5207\u6362\u5230\u8FDC\u7A0B\u7FFB\u8BD1\u6A21\u5F0F');
    }

    // 逐一尝试候选标签页，直到成功、全局致命错误或全部候选失败。
    // 候选级失败（标签页关闭/无帧/拒绝注入/空结果等）继续下一个候选；
    // 内置 AI 不可用、语言对不支持等致命错误立即中止且不降级。
    const outcome = await BuiltInAIErrors.runCandidates(
      candidates,
      function (candidate) {
        return translateWithBuiltInAI(text, config.targetLanguage, candidate);
      },
      {
        onCandidateError: function (err, candidate) {
          var msg = err && err.message ? err.message : String(err || '');
          debugLog('[AI Translator] 标签页', candidate, '不可注入:', msg.substring(0, 60));
        }
      }
    );

    if (outcome.status === 'ok') {
      return { translation: outcome.value, mode: effectiveMode };
    }
    if (outcome.status === 'fatal') {
      throw outcome.error;
    }

    // 全部候选都失败，有 Key 则降级
    if (config.apiKey && config.apiKey.trim() !== '') {
      debugLog('[AI Translator] 无可注入标签页，降级到远程 API');
      const translation = await translateWithAPI(text, config, handlers);
      return { translation, mode: TRANSLATION_MODE.REMOTE };
    }
    throw outcome.error || new Error('\u6CA1\u6709\u53EF\u7528\u7684\u666E\u901A\u7F51\u9875\u6765\u6267\u884C\u79BB\u7EBFAI\u7FFB\u8BD1');
  }
  const translation = await translateWithAPI(text, config, handlers);
  return { translation, mode: effectiveMode };
}
/**
 * 查找可用于注入 MAIN world 的普通网页标签页列表
 *
 * 顺序即注入尝试顺序：**当前窗口的活动标签页优先**（用户正在看的那一页），
 * 其余按标签页 id 升序兜底。选择规则在 InjectableTabs 纯模块里（node 可测），
 * 这里只负责取 tabs 快照——不能按 id 升序直接取第一个：那会把用户原文注入到
 * 用户根本没在看的站点（侧边栏/PDF viewer 发起时尤其明显）。
 *
 * 排除 excludeTabId（发起请求的扩展页，注入必然失败）。
 */
async function findInjectableTab(excludeTabId) {
  var allTabs = await chrome.tabs.query({});
  var activeTabId = await activeWindowTabId();
  var candidates = InjectableTabs.selectInjectableTabs(allTabs, {
    excludeTabId: excludeTabId,
    activeTabId: activeTabId
  });
  if (candidates.length > 0) {
    debugLog('[AI Translator] 找到', candidates.length, '个可注入标签页（活动页优先）:', candidates);
  }
  return candidates;
}

/**
 * 当前（最后聚焦的）窗口的活动标签页 id；取不到时返回 null（退回稳定顺序兜底）。
 * 只用于排序偏好，查询失败不影响翻译主流程。
 */
async function activeWindowTabId() {
  try {
    var tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    var id = tabs && tabs[0] ? tabs[0].id : null;
    return typeof id === 'number' ? id : null;
  } catch (e) {
    return null;
  }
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
  const isExtPage = MessageUtils.isExtensionPage(tab);
  debugLog('[AI Translator] sendTabTrigger:', {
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
    // 整页翻译：收集页面全部文本块批量翻译（PDF viewer 无 DOM 文本，由接收方拒绝）
    chrome.contextMenus.create({
      id: 'translate-page-all',
      title: '📄 翻译整页',
      contexts: ['page']
    });
    // 还原整页翻译：移除页面上全部翻译块（含区块翻译产生的）
    chrome.contextMenus.create({
      id: 'revert-page-translate',
      title: '↩️ 还原整页翻译',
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
// 主路径：浏览器原生行为，Chrome 系最可靠；Vivaldi 等浏览器可能不支持（静默不生效）
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(function (e) {
  debugLog('[AI Translator] 侧边栏初始化失败:', safeErrorMessage(e));
});

// 兜底：openPanelOnActionClick 不生效的浏览器（如 Vivaldi）点击图标会触发 onClicked。
// sidePanel.open() 有硬性约束——只能在用户手势的同步调用栈内调用：
// 此处必须保持回调首行直接调用，前面绝不能 await 任何异步操作（读配置/storage 都不行），
// 否则手势状态丢失必然报 "may only be called in response to a user gesture"；
// 失败后延迟重试同样永远无效（手势不可恢复），因此只记录一次并给出替代入口指引。
chrome.action.onClicked.addListener(function (tab) {
  if (!tab || !tab.id) return;
  chrome.sidePanel.open({ tabId: tab.id }).catch(function (e) {
    debugLog('[AI Translator] sidePanel.open() 失败:', safeErrorMessage(e),
      '——替代入口：把扩展面板地址添加为浏览器侧边面板/网页面板');
  });
});

chrome.contextMenus.onClicked.addListener(function (info, tab) {
  if (info.menuItemId === 'translate-page' && tab && tab.id) {
    sendTabTrigger(tab, { action: 'trigger-page-translate' }).catch(function (e) {
      debugLog('[AI Translator] Failed to send trigger-page-translate:', safeErrorMessage(e));
    });
  }
  if (info.menuItemId === 'translate-page-all' && tab && tab.id) {
    // PDF viewer 的 canvas 渲染无 DOM 文本，整页翻译不可用——点击静默忽略（等价隐藏入口）
    if (tab.url && tab.url.includes('pdf-viewer.html')) return;
    sendTabTrigger(tab, { action: 'trigger-page-translate-all' }).catch(function (e) {
      debugLog('[AI Translator] Failed to send trigger-page-translate-all:', safeErrorMessage(e));
    });
  }
  if (info.menuItemId === 'revert-page-translate' && tab && tab.id) {
    // 还原同样只对普通页生效
    if (tab.url && tab.url.includes('pdf-viewer.html')) return;
    sendTabTrigger(tab, { action: 'revert-page-translate' }).catch(function (e) {
      debugLog('[AI Translator] Failed to send revert-page-translate:', safeErrorMessage(e));
    });
  }
  if (info.menuItemId === 'translate-selection' && tab && tab.id) {
    // 选中文本后右键翻译：复用 content.js 的 trigger-translation 消息
    // content.js 会读取 window.getSelection() 并弹出翻译弹窗
    sendTabTrigger(tab, { action: 'trigger-translation' }).catch(function (e) {
      debugLog('[AI Translator] Failed to send trigger-translation:', safeErrorMessage(e));
    });
  }
  if (info.menuItemId === 'translate-image' && tab && tab.id) {
    // 图片选区翻译：进入截图选区模式
    sendTabTrigger(tab, { action: 'trigger-image-translate' }).catch(function (e) {
      debugLog('[AI Translator] Failed to send trigger-image-translate:', safeErrorMessage(e));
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
    MessageUtils.sendSafely({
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
    } else if (command === 'translate-all-page') {
      // 整页翻译（与右键菜单「翻译整页」一致）
      sendTabTrigger(tab, { action: 'trigger-page-translate-all' }).catch(function () {
        // 页面可能没有加载 page-translate.js，静默失败
      });
    } else if (command === 'toggle-image-translate') {
      // 进入图片选区翻译模式（与右键菜单「图片选区翻译」一致）
      sendTabTrigger(tab, { action: 'trigger-image-translate' }).catch(function () {
        // 页面可能没有加载 image-translate.js，静默失败
      });
    }
  } catch (error) {
    debugLog('[AI Translator] Command handler error:', safeErrorMessage(error));
  }
});
