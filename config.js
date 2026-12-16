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
  apiBaseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-flash',
  customModel: '',
  targetLanguage: 'zh-CN',
  systemPrompt: '你是一个专业的翻译助手。请将用户提供的文本翻译成目标语言，只返回翻译结果，保留原文的段落结构和换行，不要添加解释或其他内容。必须翻译全部文本内容，包括单词、短语和列表项，不要原样照搬（专有名词除外）。',
  disableThinking: true,
  // 侧边栏翻译历史上限（条）
  historyLimit: 300,

  // ==================== 图片翻译模型配置（独立双模型）====================
  // 用于扫描件 PDF / 图片内容的 OCR + 翻译，调用多模态 LLM
  imageApiKey: '',
  imageApiBaseUrl: 'https://api.deepseek.com/v1',
  imageModel: 'deepseek-flash',
  imageCustomModel: '',
  imageSystemPrompt: '你是一个专业的 OCR + 翻译助手。请识别图片中的所有文字，将其翻译成目标语言，只返回译文，保留原文的段落结构。',

  // ==================== UI 配置 ====================
  // UI 主题：'candy' 软糖（奶油底糖果色）| 'glass' 玻璃悬浮（磨砂玻璃 + 靛紫渐变）
  uiTheme: 'candy',
  // 翻译弹窗字体大小（px）
  fontSize: 14,
  // 翻译弹窗宽度（px）— 软糖主题（气泡布局）需要更宽的弹窗
  popupWidth: 372,
  // 翻译弹窗高度（px）— 阶段2新增，0 = 自适应内容
  popupHeight: 0,
  // 翻译弹窗边框颜色（软糖主题默认奶油橙，与弹窗圆角边框一致）
  popupBorderColor: '#FFE3D3',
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
  // 流式输出（默认开启）：译文逐段长出来，思考阶段显示「思考中 · Ns」。
  // 退出开关：部分第三方兼容代理在 stream:true 下直接报错或返回不兼容的响应，
  // 关掉后退回一次性请求 + 一次性渲染（与改造前行为一致）。
  streamOutput: true,
  // 预翻译（默认开启）：选区图标出现的那一刻就把 ≤100 码点的候选文本先翻好。
  // 只在**远程**模式生效（本地每次调用都要重建翻译器实例，冷启动预取是负收益）；
  // 预取产物只进内存缓存，用户真的点中后才提升为正式条目落盘。
  // 隐私：远程模式下会把未点击的短文本发送到翻译 API（设置页内联说明，可一键关闭）。
  prefetchTranslation: true,

  // ==================== 调试 ====================
  // 调试日志开关（默认关闭）：无设置页 UI，仅在 chrome.storage.sync 手动写入
  // { debugLog: true } 后，content/background 的 debugLog() 才输出到控制台
  debugLog: false
};

// ==================== 供应商 Base URL（唯一出处）====================
// 下拉项各自携带所属 baseUrl：选中模型时自动回填 API 地址，避免「模型与地址错配」的 404。
// 未列入清单的供应商（OpenAI 等）走「自定义模型」，地址手动填写。
const PROVIDER_BASE_URLS = {
  deepseek: 'https://api.deepseek.com/v1',
  bigmodel: 'https://open.bigmodel.cn/api/paas/v4',
  moonshot: 'https://api.moonshot.cn/v1',
  minimax: 'https://api.minimax.cn/v1',
  stepfun: 'https://api.stepfun.com/v1',
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  volcengine: 'https://ark.cn-beijing.volces.com/api/v3',
  hunyuan: 'https://api.hunyuan.cloud.tencent.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  opencode: 'https://opencode.ai/inference/openai/v1'
};

// 地址栏预设胶囊（options.js 渲染，options.html 不再手写）
const PROVIDER_PRESETS = [
  { label: 'DeepSeek', url: PROVIDER_BASE_URLS.deepseek },
  { label: '智谱 GLM', url: PROVIDER_BASE_URLS.bigmodel },
  { label: 'Kimi', url: PROVIDER_BASE_URLS.moonshot },
  { label: 'MiniMax', url: PROVIDER_BASE_URLS.minimax },
  { label: '阶跃星辰', url: PROVIDER_BASE_URLS.stepfun },
  { label: '阿里百炼', url: PROVIDER_BASE_URLS.dashscope },
  { label: '火山方舟', url: PROVIDER_BASE_URLS.volcengine },
  { label: '腾讯混元', url: PROVIDER_BASE_URLS.hunyuan },
  { label: 'OpenRouter', url: PROVIDER_BASE_URLS.openrouter },
  { label: 'OpenCode', url: PROVIDER_BASE_URLS.opencode }
];

// 文本翻译模型预设列表（唯一数据源）
// options.js 的 renderModelOptions() 据此生成下拉框（optgroup 按 group 首次出现顺序），
// options.html 不再手写 option（避免两份清单漂移）。
// 约定：只保留各家当前一代模型；旧模型由 LEGACY_MODEL_MAP 做一次性迁移。
// 「翻译专用」组的上下文约 4K，只适合短句/段落，不适合整页。
const TEXT_MODEL_OPTIONS = [
  // ---- DeepSeek（默认）----
  { value: 'deepseek-flash', label: 'DeepSeek Flash（默认 · 1M · 视觉）', group: 'DeepSeek', baseUrl: PROVIDER_BASE_URLS.deepseek },
  { value: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro（1M）', group: 'DeepSeek', baseUrl: PROVIDER_BASE_URLS.deepseek },
  // ---- 智谱 GLM ----
  { value: 'glm-5.3-flash', label: 'GLM-5.3-Flash（1M · 视觉）', group: '智谱 GLM', baseUrl: PROVIDER_BASE_URLS.bigmodel },
  { value: 'glm-5.3', label: 'GLM-5.3（1M · 旗舰）', group: '智谱 GLM', baseUrl: PROVIDER_BASE_URLS.bigmodel },
  // ---- 月之暗面 Kimi ----
  { value: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro（1M · 视觉）', group: '月之暗面 Kimi', baseUrl: PROVIDER_BASE_URLS.moonshot },
  { value: 'kimi-k3.1-pro-highspeed', label: 'Kimi K3.1 Pro 高速版', group: '月之暗面 Kimi', baseUrl: PROVIDER_BASE_URLS.moonshot },
  // ---- MiniMax ----
  { value: 'MiniMax-M3.1-Flash', label: 'MiniMax M3.1 Flash（1M · 视觉）', group: 'MiniMax', baseUrl: PROVIDER_BASE_URLS.minimax },
  { value: 'MiniMax-M3', label: 'MiniMax M3（1M · 视觉）', group: 'MiniMax', baseUrl: PROVIDER_BASE_URLS.minimax },
  // ---- 阶跃星辰 ----
  { value: 'step-3.7-flash', label: 'Step 3.7 Flash（256K · 多模态）', group: '阶跃星辰', baseUrl: PROVIDER_BASE_URLS.stepfun },
  { value: 'step-5', label: 'Step 5（1M · 多模态）', group: '阶跃星辰', baseUrl: PROVIDER_BASE_URLS.stepfun },
  // ---- 阿里百炼 ----
  { value: 'qwen4-max', label: 'Qwen4-Max（1M · 视觉）', group: '阿里百炼', baseUrl: PROVIDER_BASE_URLS.dashscope },
  { value: 'qwen3.8-flash', label: 'Qwen3.8-Flash（1M · 视觉 · 快）', group: '阿里百炼', baseUrl: PROVIDER_BASE_URLS.dashscope },
  // ---- 字节火山方舟 ----
  { value: 'doubao-seed-2-1-pro-260915', label: '豆包 Seed 2.1 Pro（1M · 视觉）', group: '字节火山方舟', baseUrl: PROVIDER_BASE_URLS.volcengine },
  { value: 'doubao-seed-2-1-lite-260915', label: '豆包 Seed 2.1 Lite（1M · 视觉 · 快）', group: '字节火山方舟', baseUrl: PROVIDER_BASE_URLS.volcengine },
  // ---- 翻译专用（短文本）----
  { value: 'qwen-mt-plus', label: 'Qwen-MT Plus（阿里）', group: '翻译专用（短文本 4K）', baseUrl: PROVIDER_BASE_URLS.dashscope },
  { value: 'qwen-mt-flash', label: 'Qwen-MT Flash（阿里 · 快）', group: '翻译专用（短文本 4K）', baseUrl: PROVIDER_BASE_URLS.dashscope },
  { value: 'doubao-seed-translation-250915', label: '豆包翻译（字节）', group: '翻译专用（短文本 4K）', baseUrl: PROVIDER_BASE_URLS.volcengine },
  { value: 'hunyuan-translation', label: '混元翻译（腾讯）', group: '翻译专用（短文本 4K）', baseUrl: PROVIDER_BASE_URLS.hunyuan },
  // ---- 聚合平台（只保留常用旗舰，其余走自定义）----
  { value: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5（OpenRouter）', group: '聚合平台', baseUrl: PROVIDER_BASE_URLS.openrouter },
  { value: 'google/gemini-4-argon', label: 'Gemini 4 Argon（OpenRouter · 多模态）', group: '聚合平台', baseUrl: PROVIDER_BASE_URLS.openrouter },
  { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5（OpenCode）', group: '聚合平台', baseUrl: PROVIDER_BASE_URLS.opencode },
  { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash（OpenCode）', group: '聚合平台', baseUrl: PROVIDER_BASE_URLS.opencode },
  // ---- 自定义（OpenAI 及其它任意 OpenAI 兼容服务）----
  { value: 'custom', label: '自定义模型（任意 OpenAI 兼容）', group: '其他', baseUrl: '' }
];

// 图片翻译模型预设列表（已知多模态模型）
// 唯一数据源：options.js 的 renderImageModelOptions() 据此生成下拉框。
// 注意：官方 API 不用 provider/ 前缀；SiliconFlow 等中转已移除，改用「自定义模型」。
const IMAGE_MODEL_OPTIONS = [
  { value: 'deepseek-flash', label: 'DeepSeek Flash（默认 · 视觉）', group: 'DeepSeek', baseUrl: PROVIDER_BASE_URLS.deepseek },
  { value: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro', group: '月之暗面 Kimi', baseUrl: PROVIDER_BASE_URLS.moonshot },
  { value: 'MiniMax-M3.1-Flash', label: 'MiniMax M3.1 Flash', group: 'MiniMax', baseUrl: PROVIDER_BASE_URLS.minimax },
  { value: 'qwen3-vl-plus', label: 'Qwen3-VL-Plus', group: '阿里百炼', baseUrl: PROVIDER_BASE_URLS.dashscope },
  { value: 'qwen4-max', label: 'Qwen4-Max（视觉理解）', group: '阿里百炼', baseUrl: PROVIDER_BASE_URLS.dashscope },
  { value: 'glm-5.3-flash', label: 'GLM-5.3-Flash', group: '智谱 GLM', baseUrl: PROVIDER_BASE_URLS.bigmodel },
  { value: 'step-3.7-flash', label: 'Step 3.7 Flash', group: '阶跃星辰', baseUrl: PROVIDER_BASE_URLS.stepfun },
  { value: 'doubao-seed-2-1-lite-260915', label: '豆包 Seed 2.1 Lite', group: '字节火山方舟', baseUrl: PROVIDER_BASE_URLS.volcengine },
  { value: 'custom', label: '自定义模型', group: '其他', baseUrl: '' }
];

// 旧模型 ID → 新模型 ID（一次性迁移，避免老用户 storage 里的死 ID 直接 404）
// 'custom' 表示该模型不再进清单，但保留原模型名走「自定义模型」以免打断现有配置
const LEGACY_MODEL_MAP = {
  // DeepSeek：官方已下架 chat/reasoner，v4-flash 已退役
  'deepseek-chat': 'deepseek-flash',
  'deepseek-reasoner': 'deepseek-v4-pro',
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
  // OpenAI：不再进清单，只做兼容实现（原样保留可用）
  'gpt-4o': 'custom',
  'gpt-4o-mini': 'custom',
  'gpt-4-turbo': 'custom',
  'gpt-4-vision-preview': 'custom',
  // Kimi：k2.x 全线下线
  'kimi-k2.5': 'kimi-k3.1-pro',
  'kimi-k2.6': 'kimi-k3.1-pro',
  'kimi-k2.7-code': 'kimi-k3.1-pro',
  'kimi-k2.7-code-highspeed': 'kimi-k3.1-pro-highspeed',
  'kimi-latest': 'kimi-k3.1-pro',
  'moonshot-v1-8k': 'kimi-k3.1-pro',
  'moonshot-v1-32k': 'kimi-k3.1-pro',
  'moonshot-v1-128k': 'kimi-k3.1-pro',
  'moonshot-v1-auto': 'kimi-k3.1-pro',
  // 智谱旧版
  'glm-4.5': 'glm-5.3',
  'glm-4.5-air': 'glm-5.3-flash',
  'glm-4.5v': 'glm-5.3-flash',
  'glm-4.6': 'glm-5.3',
  'glm-4.6v': 'glm-5.3-flash',
  'glm-4.7': 'glm-5.3',
  'glm-4.7-flash': 'glm-5.3-flash',
  // 视觉旧名
  'qwen-vl-max': 'qwen3-vl-plus',
  // MiniMax：M2.x 已下线
  'MiniMax-M2': 'MiniMax-M3.1-Flash',
  'MiniMax-M2.1': 'MiniMax-M3.1-Flash',
  'MiniMax-M2.5': 'MiniMax-M3.1-Flash',
  'MiniMax-M2.7': 'MiniMax-M3.1-Flash',
  // SiliconFlow 中转：去列表后保留为自定义（不擅自改 base URL，避免用错 key）
  'Qwen/Qwen3-VL-235B-A22B-Instruct': 'custom',
  'Qwen/Qwen3-VL-30B-A3B-Instruct': 'custom',
  'Qwen/Qwen3-235B-A22B': 'custom',
  'moonshotai/Kimi-K2.6': 'custom'
};

// 支持思考模式的模型正则模式
// 匹配已知会输出 reasoning_content / 内置推理的模型（命中后走流式 + 长超时）
// 各家新一代模型多为「默认开启思考」，漏判会导致 30s 非流式超时；新增供应商必须同步此表
const THINKING_MODEL_PATTERNS = [
  /deepseek[\.\-\/\s]*(flash|v[3-9])/i,   // deepseek-flash / deepseek-v4-pro（默认开思考）
  /glm[\.\-\/\s]*(4\.[5-9]|5)/i,          // GLM-4.5+ / 5.x（GLM-5.3 起不可关闭）
  /kimi[\.\-\/\s]*k3/i,                    // Kimi K3 系列（始终推理）
  /minimax[\.\-\/\s]*m[2-9]/i,             // MiniMax-M3 / M3.1-Flash / M2.x
  /qwen(3[\.\-]|4[\.\-])/i,                // Qwen3.x / Qwen4（qwen-mt 翻译专用不命中）
  /step-[3-9]/i,                             // Step-3.5/3.7-flash、Step-5
  /doubao-seed-(evolving|[2-9])/i,           // 豆包 Seed 2.x（seed-translation 不命中）
  /hunyuan[\.\-\/\s]*(a13b|hy[0-9])/i,      // 混元混合推理
  /\bo[1-9][\-\s\/]|\bo[1-9]$/i,             // OpenAI o 系列（自定义模型兜底）
  /gpt-[5-9]/i,                              // GPT-5+ 内置推理（参数不可关，走流式长超时）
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
  const url = (apiBaseUrl || '').toLowerCase();
  if (url.includes('siliconflow')) return 'siliconflow';
  if (url.includes('anthropic')) return 'anthropic';
  if (url.includes('deepseek')) return 'deepseek';
  if (url.includes('bigmodel') || url.includes('zhipu')) return 'bigmodel';
  if (url.includes('moonshot') || url.includes('kimi')) return 'moonshot';
  if (url.includes('minimax')) return 'minimax';
  if (url.includes('stepfun')) return 'stepfun';
  if (url.includes('dashscope') || url.includes('aliyuncs')) return 'dashscope';
  if (url.includes('volces') || url.includes('volcengine')) return 'volcengine';
  if (url.includes('hunyuan') || url.includes('tencent')) return 'hunyuan';
  if (url.includes('openrouter')) return 'openrouter';
  if (url.includes('opencode')) return 'opencode';
  return 'openai-compatible';
}

/**
 * 在文本/图片两份清单里按模型 ID 找预设项（拿它的 baseUrl / 分组）
 */
function findModelOption(modelName) {
  if (!modelName) return null;
  return TEXT_MODEL_OPTIONS.find(function (o) { return o.value === modelName; }) ||
    IMAGE_MODEL_OPTIONS.find(function (o) { return o.value === modelName; }) ||
    null;
}

/**
 * 旧模型 ID 迁移（纯函数，无 chrome 依赖）
 *
 * 规则：
 *   1. 历史模型名指向新 ID 时，只有「原 base URL 与新模型同一供应商」才替换；
 *      供应商不同说明用户用的是别家中转/key，替换会 404 —— 退化为「自定义模型」保留原模型名。
 *   2. 映射到 'custom' 的（OpenAI / SiliconFlow 中转）一律退化为自定义，原模型名与地址都不动。
 *   3. 迁移不改 base URL：地址是用户 key 的归属，改地址等于让用户的 key 失效。
 *
 * @param {Object} config - { model, customModel, apiBaseUrl, imageModel, imageCustomModel, imageApiBaseUrl }
 * @returns {Object} 迁移后的新对象（不修改入参）
 */
function migrateModelConfig(config) {
  if (!config) return config;
  const next = Object.assign({}, config);

  function migratePair(modelKey, customKey, baseUrlKey) {
    const current = next[modelKey];
    const mapped = LEGACY_MODEL_MAP[current];
    if (!mapped) return;

    if (mapped === 'custom') {
      next[modelKey] = 'custom';
      if (!next[customKey]) next[customKey] = current;
      return;
    }

    const option = findModelOption(mapped);
    if (!option) return;
    const sameProvider = detectProvider(next[baseUrlKey]) === detectProvider(option.baseUrl);
    if (sameProvider) {
      next[modelKey] = mapped;
    } else {
      next[modelKey] = 'custom';
      if (!next[customKey]) next[customKey] = current;
    }
  }

  migratePair('model', 'customModel', 'apiBaseUrl');
  migratePair('imageModel', 'imageCustomModel', 'imageApiBaseUrl');
  return next;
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
    // 旧模型 ID（deepseek-chat / kimi-k2.6 / gpt-4o 等）读时即迁移，
    // 老用户不开设置页也不会拿着已下架的模型名去打 API
    return migrateModelConfig(result);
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
  window.PROVIDER_BASE_URLS = PROVIDER_BASE_URLS;
  window.PROVIDER_PRESETS = PROVIDER_PRESETS;
  window.TEXT_MODEL_OPTIONS = TEXT_MODEL_OPTIONS;
  window.IMAGE_MODEL_OPTIONS = IMAGE_MODEL_OPTIONS;
  window.LEGACY_MODEL_MAP = LEGACY_MODEL_MAP;
  window.THINKING_MODEL_PATTERNS = THINKING_MODEL_PATTERNS;
  window.ERROR_MESSAGES = ERROR_MESSAGES;
  window.BUILTIN_AI_ERRORS = BUILTIN_AI_ERRORS;
  window.getFriendlyErrorMessage = getFriendlyErrorMessage;
  window.modelSupportsThinking = modelSupportsThinking;
  window.findModelOption = findModelOption;
  window.migrateModelConfig = migrateModelConfig;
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
    PROVIDER_BASE_URLS: PROVIDER_BASE_URLS,
    PROVIDER_PRESETS: PROVIDER_PRESETS,
    TEXT_MODEL_OPTIONS: TEXT_MODEL_OPTIONS,
    IMAGE_MODEL_OPTIONS: IMAGE_MODEL_OPTIONS,
    LEGACY_MODEL_MAP: LEGACY_MODEL_MAP,
    THINKING_MODEL_PATTERNS: THINKING_MODEL_PATTERNS,
    ERROR_MESSAGES: ERROR_MESSAGES,
    BUILTIN_AI_ERRORS: BUILTIN_AI_ERRORS,
    getFriendlyErrorMessage: getFriendlyErrorMessage,
    modelSupportsThinking: modelSupportsThinking,
    findModelOption: findModelOption,
    migrateModelConfig: migrateModelConfig,
    detectProvider: detectProvider,
    mapToBuiltInAILanguage: mapToBuiltInAILanguage,
    getEffectiveMode: getEffectiveMode,
    debugLog: debugLog,
    setDebugLogEnabled: setDebugLogEnabled
  };
}
