/**
 * 共享配置模块 - 统一管理默认配置
 * 避免 DEFAULT_CONFIG 在多个文件中重复定义
 */

// 译文缓存的扩展存储键（内容脚本写入、设置页清除，唯一来源）
const CACHE_STORAGE_KEY = 'translation_cache_v1';

// ==================== 翻译模式枚举 ====================
const TRANSLATION_MODE = {
  LOCAL: 'local',     // Chrome 内置离线翻译 (TranslateKit，无需网络)
  REMOTE: 'remote'    // 远程大语言模型 API（需配置 API Key）
};

// ==================== Chrome 内置 AI 翻译语言码映射 ====================
// 将用户配置的语种代码（zh-CN 等）转换为内置 AI 使用的 BCP 47 短码
const BUILTIN_AI_LANG_MAP = {
  'zh-CN': 'zh',
  'zh-TW': 'zh-Hant',
  'en': 'en',
  'ja': 'ja',
  'ko': 'ko',
  'fr': 'fr',
  'de': 'de',
  'es': 'es',
  'ru': 'ru'
};

// 默认配置
const DEFAULT_CONFIG = {
  // ==================== 文本翻译模型配置 ====================
  // 翻译模式：用户首选模式，实际使用请调用 getEffectiveMode()
  translationMode: TRANSLATION_MODE.REMOTE,
  apiKey: '',
  apiBaseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  customModel: '',
  targetLanguage: 'zh-CN',
  systemPrompt: '你是一个专业的翻译助手。请将用户提供的文本翻译成目标语言，只返回翻译结果，保留原文的段落结构和换行，不要添加解释或其他内容。必须翻译全部文本内容，包括单词、短语和列表项，不要原样照搬（专有名词除外）。',
  disableThinking: true,
  // 侧边栏翻译历史上限（条）
  historyLimit: 300,

  // ==================== 图片翻译模型配置（独立双模型）====================
  // 用于扫描件 PDF / 图片内容的 OCR + 翻译，调用多模态 LLM
  imageApiKey: '',
  imageApiBaseUrl: 'https://api.moonshot.ai/v1',
  imageModel: 'kimi-k2.6',
  imageCustomModel: '',
  imageSystemPrompt: '你是一个专业的 OCR + 翻译助手。请识别图片中的所有文字，将其翻译成目标语言，只返回译文，保留原文的段落结构。',

  // ==================== UI 配置 ====================
  // 翻译弹窗字体大小（px）
  fontSize: 14,
  // 翻译弹窗宽度（px）
  popupWidth: 280,
  // 翻译弹窗高度（px）— 阶段2新增，0 = 自适应内容
  popupHeight: 0,
  // 翻译弹窗边框颜色（默认与翻译文字颜色一致#1a365d）
  popupBorderColor: '#1a365d',
  // 翻译弹窗边框宽度（px）
  popupBorderWidth: 2,
  // FAB 位置 {x,y}（px，相对视口左上）— null = 默认右下 24/24
  fabPos: null,
  // 翻译弹窗位置 {x,y}（px，相对视口左上）— null = 跟随选中位置
  popupPos: null,
  // 全文翻译悬浮按钮
  showPageTranslateFab: false,
  // PDF 自动拦截（访问 .pdf URL 自动跳转到扩展查看器）
  autoInterceptPdf: true,
  // PDF 水印处理的激進模式：图层/文字特征都没命中时，按检测到的水印区域做像素清理。
  // 默认关闭：像素方案对图片型水印是唯一出路，但存在误伤风险（因此带安全校验：
  // 暗像素/彩色像素减少 > 0.2% 会直接放弃）。
  watermarkAggressive: false,

  // ==================== 调试 ====================
  // 调试日志开关（默认关闭）：无设置页 UI，仅在 chrome.storage.sync 手动写入
  // { debugLog: true } 后，content/background 的 debugLog() 才输出到控制台
  debugLog: false
};

// 图片翻译模型预设列表（已知多模态模型）
// 唯一数据源：options.js 的 renderImageModelOptions() 据此生成下拉框，
// options.html 不再手写一份相同的 option（避免两份清单漂移）
// 用户也可选「自定义模型」手动输入
// 注意：官方 API 不用 provider/ 前缀，SiliconFlow 中转需要 provider/ 前缀
const IMAGE_MODEL_OPTIONS = [
  // Moonshot 官方 API
  { value: 'kimi-k2.6', label: 'Kimi K2.6 (Moonshot)', group: 'Moonshot (Kimi)' },
  // MiniMax 官方 API（注意大写 M）
  { value: 'MiniMax-M3', label: 'MiniMax-M3', group: 'MiniMax' },
  // Qwen 官方 API（DashScope）
  { value: 'qwen-vl-max', label: 'Qwen-VL-Max (DashScope)', group: 'Qwen (通义千问)' },
  { value: 'qwen3-vl-plus', label: 'Qwen3-VL-Plus (DashScope)', group: 'Qwen (通义千问)' },
  // SiliconFlow 中转（需要 provider/ 前缀）
  { value: 'Qwen/Qwen3-VL-235B-A22B-Instruct', label: 'Qwen3-VL-235B (SiliconFlow)', group: 'SiliconFlow 中转' },
  { value: 'Qwen/Qwen3-VL-30B-A3B-Instruct', label: 'Qwen3-VL-30B-A3B (SiliconFlow)', group: 'SiliconFlow 中转' },
  { value: 'moonshotai/Kimi-K2.6', label: 'Kimi-K2.6 (SiliconFlow)', group: 'SiliconFlow 中转' },
  // 自定义
  { value: 'custom', label: '自定义模型', group: '其他' }
];

// 支持思考模式的模型正则模式
// 匹配已知会输出 reasoning_content 的推理/思考模型
const THINKING_MODEL_PATTERNS = [
  /qwen3[\.\-]/i,                        // Qwen3-*, Qwen3.5-*
  /glm[\-\.\/\s]*(4\.[5-9]|5)/i,         // GLM-4.5+, GLM-5（不含 glm-4-9b 等旧模型）
  /deepseek[\-\.\/\s]*(r1|reasoner)/i,   // DeepSeek-R1, DeepSeek-Reasoner
  /deepseek[\-\.\/\s]*v3[\.\-]2/i,       // DeepSeek-V3.2
  /v3[\.\-]1[\-\.]terminus/i,            // V3.1-Terminus
  /hunyuan[\-\.\/\s]*a13b/i,             // Hunyuan-A13B
  /\bo1[\-\s\/]/i,                        // OpenAI o1-mini, o1-preview 等
  /\bo1$/i,                               // OpenAI o1
];

// 错误消息映射（用户友好的错误提示）
const ERROR_MESSAGES = {
  '401': 'API 密钥无效，请检查设置',
  '403': 'API 密钥权限不足',
  '404': 'API 地址或模型不存在',
  '429': '请求过于频繁，请稍后重试',
  '500': 'API 服务暂时不可用',
  '502': 'API 服务网关错误',
  '503': 'API 服务暂时不可用',
  'ENOTFOUND': '无法连接到 API 服务器，请检查网络',
  'ETIMEDOUT': '连接超时，请检查网络',
  'ECONNREFUSED': '服务器拒绝连接',
  'abort': '请求超时，请检查网络连接'
};

// 超时配置已收敛到 builtin-ai-core.js 的 BuiltInAICore.TIMEOUTS（唯一出处，
// 注入 MAIN world 时序列化展开；此处不再维护副本避免漂移）

// Chrome 内置 AI 翻译相关错误消息
const BUILTIN_AI_ERRORS = {
  'API_NOT_AVAILABLE': 'Chrome 内置翻译 API 不可用。请确保：\n1) Chrome 版本 ≥ 131\n2) 已开启 chrome://flags/#translation-api',
  'PACK_NOT_INSTALLED': '离线翻译语言包未安装。请在扩展设置页点击「安装语言包」下载。',
  'TIMEOUT': '翻译超时，请重试',
  'EMPTY_RESULT': '翻译结果为空，请重试',
  'UNSUPPORTED_LANGUAGE': '当前目标语言暂不支持离线翻译',
  'USER_ACTIVATION': '需要用户交互。请先点击页面任意位置，再选中文本进行翻译。'
};

/**
 * 获取用户友好的错误消息
 */
function getFriendlyErrorMessage(error) {
  if (!error || !error.message) return '未知错误';

  // 1) 优先按结构化的状态码映射：RequestError 携带 status，
  //    即使错误体是服务端英文原文（如 {"error":{"message":"Incorrect API key"}}）也能正确归一
  if (error.status && ERROR_MESSAGES[String(error.status)]) {
    return ERROR_MESSAGES[String(error.status)];
  }

  // 2) 按类型化错误归一（RequestError.type）：超时/网络/解析各有稳定文案
  if (error.type === 'timeout') return ERROR_MESSAGES['abort'];
  if (error.type === 'network' && /Failed to fetch|NetworkError|Load failed/i.test(error.message)) {
    return ERROR_MESSAGES['ENOTFOUND'];
  }

  // 3) 回落到文案匹配：用更精确的正则，避免 URL 里出现 401 等数字误匹配
  //    形如 "HTTP 401" / "HTTP 401:" / "401:" （紧跟冒号）
  for (const [code, msg] of Object.entries(ERROR_MESSAGES)) {
    const httpRe = new RegExp('HTTP\\s+' + code + '\\b', 'i');
    const colonRe = new RegExp('(?:^|\\s)' + code + '\\s*:', '');
    if (httpRe.test(error.message) || colonRe.test(error.message)) {
      return msg;
    }
  }

  // 检查网络错误（ENOTFOUND/ETIMEDOUT/ECONNREFUSED 这些 errno 形式更精确）
  // 真实文案多为 "The operation was aborted"，故同时接受 abort / aborted
  if (error.name === 'AbortError' || /abort(ed)?\b/i.test(error.message)) {
    return ERROR_MESSAGES['abort'];
  }
  if (/\bENOTFOUND\b/.test(error.message)) return ERROR_MESSAGES['ENOTFOUND'];
  if (/\bETIMEDOUT\b/.test(error.message)) return ERROR_MESSAGES['ETIMEDOUT'];
  if (/\bECONNREFUSED\b/.test(error.message)) return ERROR_MESSAGES['ECONNREFUSED'];

  // 默认返回原始错误消息
  return error.message;
}

/**
 * 检查模型是否支持思考模式
 */
function modelSupportsThinking(modelName) {
  return THINKING_MODEL_PATTERNS.some(pattern => pattern.test(modelName));
}

/**
 * 检测API供应商（基于 Base URL）
 * 用于决定思考模式参数格式等供应商差异
 */
function detectProvider(apiBaseUrl) {
  const url = apiBaseUrl.toLowerCase();
  if (url.includes('siliconflow')) return 'siliconflow';
  if (url.includes('anthropic')) return 'anthropic';
  if (url.includes('deepseek')) return 'deepseek';
  return 'openai-compatible';
}

/**
 * 将用户配置的语种代码映射为 Chrome 内置 AI 的 BCP 47 短码
 * @param {string} langCode - 用户配置的语种（如 'zh-CN', 'en'）
 * @returns {string} BCP 47 短码（如 'zh', 'en'）
 */
function mapToBuiltInAILanguage(langCode) {
  const mapped = BUILTIN_AI_LANG_MAP[langCode];
  if (mapped) return mapped;
  // 尝试取连字符前的部分
  const base = langCode.split('-')[0];
  return base || 'zh';
}

/**
 * 获取实际生效的翻译模式
 * 
 * 规则：
 * 1. 如果用户选择的模式是 LOCAL → 直接使用 LOCAL
 * 2. 如果用户选择的模式是 REMOTE 但未配置 API Key → 自动降级为 LOCAL
 * 3. 如果用户选择的模式是 REMOTE 且已配置 API Key → 使用 REMOTE
 * 
 * @param {Object} config - 用户配置（含 apiKey 和 translationMode）
 * @returns {string} TRANSLATION_MODE.LOCAL 或 TRANSLATION_MODE.REMOTE
 */
function getEffectiveMode(config) {
  if (!config) {
    return TRANSLATION_MODE.LOCAL;
  }

  // 用户选择了本地模式 → 直接本地
  if (config.translationMode === TRANSLATION_MODE.LOCAL) {
    return TRANSLATION_MODE.LOCAL;
  }

  // 用户选择了远程模式，但未配置 API Key → 自动降级
  if (!config.apiKey || config.apiKey.trim() === '') {
    return TRANSLATION_MODE.LOCAL;
  }

  // 用户选择了远程模式且已配置 Key
  return TRANSLATION_MODE.REMOTE;
}

/**
 * 从 chrome.storage.sync 获取完整配置（合并默认值）
 * 在 content script 和 background script 中均可使用
 */
async function loadConfig() {
  try {
    const result = await chrome.storage.sync.get(DEFAULT_CONFIG);
    return result;
  } catch (error) {
    console.error('[AI Translator] Failed to load config:', error);
    return { ...DEFAULT_CONFIG };
  }
}

// ==================== 调试日志 ====================

// 调试开关默认关闭；开启方式（开发者手动）：
//   chrome.storage.sync.set({ debugLog: true })
// 内容脚本 / Service Worker 启动时读取一次；读取完成前产生的日志不会输出
var debugLogEnabled = false;

function setDebugLogEnabled(enabled) {
  debugLogEnabled = enabled === true;
}

/**
 * 调试日志：仅当 debugLog 开关开启时输出
 * 用户选中文本、请求体等敏感信息只允许走这里，绝不无条件进控制台
 */
function debugLog() {
  if (!debugLogEnabled) return;
  console.log.apply(console, arguments);
}

// 自初始化：读取存储开关（node/无 chrome 环境静默跳过）
if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync &&
    typeof chrome.storage.sync.get === 'function') {
  try {
    var debugFlagRequest = chrome.storage.sync.get({ debugLog: false });
    if (debugFlagRequest && typeof debugFlagRequest.then === 'function') {
      debugFlagRequest.then(function (stored) {
        setDebugLogEnabled(stored && stored.debugLog);
      }).catch(function () {});
    }
  } catch (e) {
    // 读取失败保持关闭
  }
}

// 导出配置（content script / service worker 不加载 ES Module，使用全局变量）
if (typeof window !== 'undefined') {
  window.CACHE_STORAGE_KEY = CACHE_STORAGE_KEY;
  window.TRANSLATION_MODE = TRANSLATION_MODE;
  window.BUILTIN_AI_LANG_MAP = BUILTIN_AI_LANG_MAP;
  window.DEFAULT_CONFIG = DEFAULT_CONFIG;
  window.IMAGE_MODEL_OPTIONS = IMAGE_MODEL_OPTIONS;
  window.THINKING_MODEL_PATTERNS = THINKING_MODEL_PATTERNS;
  window.ERROR_MESSAGES = ERROR_MESSAGES;
  window.BUILTIN_AI_ERRORS = BUILTIN_AI_ERRORS;
  window.getFriendlyErrorMessage = getFriendlyErrorMessage;
  window.modelSupportsThinking = modelSupportsThinking;
  window.detectProvider = detectProvider;
  window.mapToBuiltInAILanguage = mapToBuiltInAILanguage;
  window.getEffectiveMode = getEffectiveMode;
  window.loadConfig = loadConfig;
  window.debugLog = debugLog;
  window.setDebugLogEnabled = setDebugLogEnabled;
}

// node 侧（共享纯逻辑模块测试）：remote-assembly.js 等 require 本模块时使用。
// 注意：loadConfig 依赖 chrome.storage，node 侧不可调用（导出仅供检测类纯函数使用）。
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CACHE_STORAGE_KEY: CACHE_STORAGE_KEY,
    TRANSLATION_MODE: TRANSLATION_MODE,
    BUILTIN_AI_LANG_MAP: BUILTIN_AI_LANG_MAP,
    DEFAULT_CONFIG: DEFAULT_CONFIG,
    IMAGE_MODEL_OPTIONS: IMAGE_MODEL_OPTIONS,
    THINKING_MODEL_PATTERNS: THINKING_MODEL_PATTERNS,
    ERROR_MESSAGES: ERROR_MESSAGES,
    BUILTIN_AI_ERRORS: BUILTIN_AI_ERRORS,
    getFriendlyErrorMessage: getFriendlyErrorMessage,
    modelSupportsThinking: modelSupportsThinking,
    detectProvider: detectProvider,
    mapToBuiltInAILanguage: mapToBuiltInAILanguage,
    getEffectiveMode: getEffectiveMode,
    debugLog: debugLog,
    setDebugLogEnabled: setDebugLogEnabled
  };
}
