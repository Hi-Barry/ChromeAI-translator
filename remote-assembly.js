/**
 * 远程 LLM 请求组装模块 — URL/headers/请求体的唯一拼装点
 *
 * interface:
 *   - buildTextRequest(config, text) → { url, headers, body, isThinkingModel, needsStreaming }
 *     config 为文本翻译配置（含 apiKey/apiBaseUrl/model/customModel/targetLanguage/systemPrompt/disableThinking）
 *     校验失败抛与既有一致的错误文案（密钥/模型未设置等；URL 格式校验保留在调用方）
 *     思考参数按 detectProvider 分厂商：enable_thinking（DashScope/SiliconFlow 等）、
 *     thinking.type（DeepSeek/火山）、reasoning_effort（GLM-5.3+/Kimi/MiniMax/Step/OpenCode）、
 *     reasoning.effort（OpenRouter）、/no_think 指令（腾讯混元）
 *     流式与否**只在这里决定**：默认 stream:true（远程文本请求一律流式）；config.streamOutput
 *     为 false 时请求体带 stream:false 且 needsStreaming=false（第三方代理不支持流式时的
 *     逃生门）。调用方只消费 needsStreaming，不得再覆写 body.stream——两处决定＝规则分叉。
 *     思考模型的 reasoning_content 由解析层忽略，只有正文增量进入渲染；关闭思考时首 token 也更早。
 *   - buildImageRequest(config, imageBase64) → { url, headers, body }
 *     config 为图片翻译配置（imageApiKey/imageApiBaseUrl/imageModel/imageCustomModel/imageSystemPrompt/targetLanguage）
 *
 * 执行（重试/超时/流式读取）不在此模块——由 HTTP 深模块（request）负责。
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 依赖 config.js 的 detectProvider / modelSupportsThinking（浏览器全局 / node require）。
 */

var RemoteAssembly = (function () {
  var configModule = null;
  if (typeof module !== 'undefined' && module.exports) {
    configModule = require('./config.js');
  } else {
    configModule = globalThis;
  }

  function detectProvider(url) { return configModule.detectProvider(url); }
  function modelSupportsThinking(name) { return configModule.modelSupportsThinking(name); }

  /**
   * 归一 base URL：去掉末尾一个或多个斜杠，保留中间路径与协议。
   * 避免拼接端点时产生 `//chat/completions` 或 `//models`。
   */
  function normalizeBaseUrl(baseUrl) {
    return String(baseUrl == null ? '' : baseUrl).replace(/\/+$/, '');
  }

  /** 测试连接端点（/models）拼装：与文本/图片请求共用同一套尾部斜杠归一 */
  function buildConnectionUrl(apiBaseUrl) {
    return normalizeBaseUrl(apiBaseUrl) + '/models';
  }

  /**
   * 文本翻译请求组装
   * 校验顺序与文案与既有实现一致（密钥 → 模型 → 目标语言提示词 → 思考参数）
   */
  function buildTextRequest(config, text) {
    var apiKey = config.apiKey;
    var apiBaseUrl = config.apiBaseUrl;
    var model = config.model;
    var customModel = config.customModel;
    var targetLanguage = config.targetLanguage;
    var systemPrompt = config.systemPrompt;
    var disableThinking = config.disableThinking;

    if (!apiKey) {
      throw new Error('API密钥未设置，请在扩展设置中配置');
    }

    // 处理自定义模型：如果 model 是 'custom'，使用 customModel 的值
    var actualModel = model === 'custom' ? customModel : model;
    if (!actualModel) {
      throw new Error('模型未设置，请选择模型或输入自定义模型ID');
    }

    // 构建系统提示词
    var finalSystemPrompt = systemPrompt.includes('目标语言') || systemPrompt.includes('target language')
      ? systemPrompt
      : systemPrompt + '\n目标语言：' + targetLanguage;

    // 强制保留段落结构：老用户 storage 里可能存着旧默认提示词，不能只靠改 DEFAULT_CONFIG
    if (!finalSystemPrompt.includes('段落结构') && !finalSystemPrompt.includes('换行')) {
      finalSystemPrompt += '\n保留原文的段落结构和换行。';
    }

    // 强制翻译全部内容：词表/列表原样输出是常见模型行为（如 "summary, report, ..." 照搬），
    // 老用户 storage 的旧提示词不含此约束，必须在此处追加而非只改 DEFAULT_CONFIG
    if (!finalSystemPrompt.includes('翻译全部文本') && !finalSystemPrompt.includes('原样')) {
      finalSystemPrompt += '\n翻译全部文本内容，包括单词、短语和列表项，不要原样照搬（专有名词除外）。';
    }

    // 检测供应商和模型能力
    var provider = detectProvider(apiBaseUrl);
    var isThinkingModel = modelSupportsThinking(actualModel);
    // 流式与否的唯一决定点：默认开（远程文本请求一律流式，思考模型的 reasoning_content
    // 由解析层丢弃、只取正文增量）；「流式输出」关闭时显式 stream:false + 按普通 JSON 读取。
    // 调用方（background）只消费 needsStreaming，不再覆写请求体。
    var streamEnabled = config.streamOutput !== false;
    var needsStreaming = streamEnabled;

    // 构建请求体（最简格式，兼容各种供应商）
    var requestBody = {
      model: actualModel,
      stream: streamEnabled,
      messages: [
        { role: 'system', content: finalSystemPrompt },
        { role: 'user', content: text }
      ]
    };

    // 根据供应商和模型能力添加思考模式参数
    // 各家「关闭思考」字段完全不同，写错字段 = 白等 30s 才报超时：
    //   DashScope / SiliconFlow / 其它 OpenAI 兼容 → enable_thinking
    //   DeepSeek / 火山方舟 → thinking.type
    //   智谱 GLM-5.3+ / Kimi K3 / MiniMax M3 / Step → 无法关闭，只能把 effort 降到 low
    //   OpenRouter / OpenCode → reasoning.effort / reasoning_effort
    //   腾讯混元 → 用户消息前加 /no_think 指令
    if (isThinkingModel) {
      if (disableThinking) {
        switch (provider) {
          case 'deepseek':
          case 'volcengine':
            requestBody.thinking = { type: 'disabled' };
            break;
          case 'bigmodel':
          case 'moonshot':
          case 'minimax':
          case 'stepfun':
            // 这些厂商的新一代模型不支持完全关闭思考，只能降到最低档
            requestBody.reasoning_effort = 'low';
            break;
          case 'openrouter':
            requestBody.reasoning = { effort: 'low' };
            break;
          case 'opencode':
            requestBody.reasoning_effort = 'low';
            break;
          case 'hunyuan':
            // 混元用 prompt 指令切快思考（官方推荐的第二种方式）
            requestBody.messages[1].content = '/no_think\n' + requestBody.messages[1].content;
            break;
          default:
            // OpenAI 兼容端点（/chat/completions）的通用字段；
            // DashScope / SiliconFlow 认可，其它端点忽略也无害
            requestBody.enable_thinking = false;
        }
      } else if (provider === 'siliconflow') {
        // SiliconFlow 需要显式开启思考模式才会输出 reasoning_content
        requestBody.enable_thinking = true;
      }
    }

    return {
      url: normalizeBaseUrl(apiBaseUrl) + '/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey
      },
      body: requestBody,
      isThinkingModel: isThinkingModel,
      needsStreaming: needsStreaming
    };
  }

  /**
   * 图片翻译请求组装（OpenAI Vision 格式）
   * 校验顺序与文案与既有实现一致（密钥 → 模型 → 提示词）
   */
  function buildImageRequest(config, imageBase64) {
    var imageApiKey = config.imageApiKey;
    var imageApiBaseUrl = config.imageApiBaseUrl;
    var imageModel = config.imageModel;
    var imageCustomModel = config.imageCustomModel;
    var imageSystemPrompt = config.imageSystemPrompt;
    var targetLanguage = config.targetLanguage;

    if (!imageApiKey) {
      throw new Error('图片翻译 API 密钥未设置，请在扩展设置中配置');
    }

    // 处理自定义模型
    var actualModel = imageModel === 'custom' ? imageCustomModel : imageModel;
    if (!actualModel) {
      throw new Error('图片翻译模型未设置，请选择模型或输入自定义模型 ID');
    }

    // 构建系统提示词
    var finalSystemPrompt = imageSystemPrompt.includes('目标语言') || imageSystemPrompt.includes('target language')
      ? imageSystemPrompt
      : imageSystemPrompt + '\n目标语言：' + targetLanguage;

    // OpenAI Vision 格式：messages 中 content 为数组，含 text + image_url
    var requestBody = {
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
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + imageBase64 } }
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

    return {
      url: normalizeBaseUrl(imageApiBaseUrl) + '/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + imageApiKey
      },
      body: requestBody
    };
  }

  return {
    buildTextRequest: buildTextRequest,
    buildImageRequest: buildImageRequest,
    normalizeBaseUrl: normalizeBaseUrl,
    buildConnectionUrl: buildConnectionUrl
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { RemoteAssembly: RemoteAssembly };
}
