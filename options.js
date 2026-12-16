// ==================== 1. DOM References ====================

const dom = {
  // 页头版本号（内容由 chrome.runtime.getManifest().version 填充）
  appVersion: document.getElementById('appVersion'),
  // 文本翻译模型
  apiKey: document.getElementById('apiKey'),
  apiBaseUrl: document.getElementById('apiBaseUrl'),
  model: document.getElementById('model'),
  customModel: document.getElementById('customModel'),
  customModelGroup: document.getElementById('customModelGroup'),
  targetLanguage: document.getElementById('targetLanguage'),
  systemPrompt: document.getElementById('systemPrompt'),
  historyLimit: document.getElementById('historyLimit'),
  disableThinking: document.getElementById('disableThinking'),
  // 图片翻译模型
  imageApiKey: document.getElementById('imageApiKey'),
  imageApiBaseUrl: document.getElementById('imageApiBaseUrl'),
  imageModel: document.getElementById('imageModel'),
  imageCustomModel: document.getElementById('imageCustomModel'),
  imageCustomModelGroup: document.getElementById('imageCustomModelGroup'),
  imageSystemPrompt: document.getElementById('imageSystemPrompt'),
  // UI 设置
  fontSize: document.getElementById('fontSize'),
  fontSizeValue: document.getElementById('fontSizeValue'),
  popupWidth: document.getElementById('popupWidth'),
  popupWidthValue: document.getElementById('popupWidthValue'),
  popupHeight: document.getElementById('popupHeight'),
  popupHeightValue: document.getElementById('popupHeightValue'),
  popupBorderColor: document.getElementById('popupBorderColor'),
  popupBorderColorValue: document.getElementById('popupBorderColorValue'),
  popupBorderWidth: document.getElementById('popupBorderWidth'),
  popupBorderWidthValue: document.getElementById('popupBorderWidthValue'),
  showPageTranslateFab: document.getElementById('showPageTranslateFab'),
  autoInterceptPdf: document.getElementById('autoInterceptPdf'),
  streamOutput: document.getElementById('streamOutput'),
  prefetchTranslation: document.getElementById('prefetchTranslation'),
  prefetchLocalHint: document.getElementById('prefetchLocalHint'),
  themeCandy: document.getElementById('themeCandy'),
  themeGlass: document.getElementById('themeGlass'),
  clearFabCacheBtn: document.getElementById('clearFabCacheBtn'),
  testBtn: document.getElementById('testBtn'),
  saveBtn: document.getElementById('saveBtn'),
  resetBtn: document.getElementById('resetBtn'),
  toastHost: document.getElementById('toastHost'),
  textPresetChips: document.getElementById('textPresetChips'),
  imagePresetChips: document.getElementById('imagePresetChips'),
  modeLocal: document.getElementById('modeLocal'),
  modeRemote: document.getElementById('modeRemote'),
  modeHint: document.getElementById('modeHint'),
  modeBadge: document.getElementById('modeBadge'),
  builtInAIStatus: document.getElementById('builtInAIStatus'),
  apiKeyRequired: document.getElementById('apiKeyRequired'),
  langPackSection: document.getElementById('langPackSection'),
  langPackIndicator: document.getElementById('langPackIndicator'),
  langPackStatusText: document.getElementById('langPackStatusText'),
  installLangPackBtn: document.getElementById('installLangPackBtn'),
  checkLangPackBtn: document.getElementById('checkLangPackBtn'),
  langPackHint: document.getElementById('langPackHint'),
};

// ==================== 2. Toast ====================

function toast(message, type = 'success') {
  const el = document.createElement('div');
  el.className = 'toast toast-' + type;
  el.textContent = message;
  el.addEventListener('click', () => el.remove());
  dom.toastHost.appendChild(el);
  setTimeout(() => { if (el.parentNode) el.remove(); }, 3500);
}

function setButtonLoading(btn, loading) {
  btn.disabled = loading;
  btn.classList.toggle('is-loading', loading);
}

// ==================== 3. Update Mode Badge ====================

function getEffectiveModeFromUI() {
  if (dom.modeLocal.checked) return TRANSLATION_MODE.LOCAL;
  if (!dom.apiKey.value.trim()) return 'degraded';
  return TRANSLATION_MODE.REMOTE;
}

function updateModeBadge() {
  const mode = getEffectiveModeFromUI();
  dom.modeBadge.dataset.mode = mode;
  if (mode === TRANSLATION_MODE.LOCAL) {
    dom.modeBadge.textContent = '离线翻译';
  } else if (mode === 'degraded') {
    dom.modeBadge.textContent = '已降级·离线';
  } else {
    dom.modeBadge.textContent = '远程翻译';
  }
}

// ==================== 4. Translation Mode ====================

function updateModeHint() {
  const isLocal = dom.modeLocal.checked;
  const hasKey = dom.apiKey.value.trim() !== '';

  if (isLocal) {
    dom.modeHint.textContent = '使用 Chrome 内置离线 AI，无需联网，无需 API 密钥';
    dom.modeHint.className = 'hint hint-info';
  } else if (!hasKey) {
    // 卡片显示「偏好」，徽章显示「本次实际生效的引擎」；两者不一致时提示必须解释原因
    dom.modeHint.textContent = '已选择远程 LLM，但缺少 API 密钥 → 本次使用本地离线';
    dom.modeHint.className = 'hint hint-warning';
  } else {
    dom.modeHint.textContent = '已配置 API 密钥，使用大语言模型翻译';
    dom.modeHint.className = 'hint hint-info';
  }

  dom.apiKeyRequired.hidden = isLocal;
  updateModeBadge();
}

/**
 * 预翻译开关的可用性：本地模式下置灰，并显示「本地模式暂不支持预取」的原因。
 *
 * 原因（spec #72 决策 15）：本地翻译每次调用都会重建翻译器实例、首次还可能触发模型下载，
 * 预取在冷启动场景是负收益。置灰时**保留**用户原来的勾选状态——切回远程不必再手动打开；
 * 内容脚本那边同样按「实际生效模式」再门控一次，所以这里只负责界面表达。
 */
function updatePrefetchAvailability() {
  const isLocal = dom.modeLocal.checked;
  if (dom.prefetchTranslation) dom.prefetchTranslation.disabled = isLocal;
  if (dom.prefetchLocalHint) dom.prefetchLocalHint.hidden = !isLocal;
}

// ==================== 5. Language Pack ====================

function setLangPackIndicator(status) {
  dom.langPackIndicator.dataset.status = status;
}

function setLangPackStatus(text, hint = '', showInstall = false, showCheck = false) {
  dom.langPackStatusText.textContent = text;
  dom.langPackHint.textContent = hint;
  dom.installLangPackBtn.hidden = !showInstall;
  dom.checkLangPackBtn.hidden = !showCheck;
}

async function checkLanguagePackStatus() {
  setLangPackIndicator('checking');
  setLangPackStatus('正在检测...', '', false, false);
  dom.langPackSection.hidden = false;

  const hasNew = typeof window.Translator !== 'undefined' && typeof window.Translator.create === 'function';
  const hasOld = !!(window.ai?.translator?.create);
  const TranslatorAPI = hasNew ? window.Translator : (hasOld ? window.ai.translator : null);

  if (!TranslatorAPI) {
    setLangPackIndicator('api-unavailable');
    setLangPackStatus(
      'Chrome 内置翻译 API 不可用',
      '请确保：1) Chrome 版本 ≥ 131  2) 已开启 chrome://flags/#translation-api',
      false, false
    );
    return;
  }

  if (!TranslatorAPI.availability) {
    setLangPackIndicator('ready');
    setLangPackStatus(
      'API 已就绪（无法检测语言包状态，旧版 API）',
      '如果翻译一直卡住，请尝试访问 chrome://on-device-translation-internals/ 手动安装。',
      true, false
    );
    return;
  }

  try {
    const targetLang = dom.targetLanguage.value;
    const targetBCP = window.mapToBuiltInAILanguage(targetLang);

    const status = await TranslatorAPI.availability({
      sourceLanguage: 'en',
      targetLanguage: targetBCP
    });

    if (status === 'readily' || status === 'available') {
      setLangPackIndicator('ready');
      setLangPackStatus(
        '语言包已安装 (en \u2192 ' + targetBCP + ')，可离线使用',
        '翻译模型已就绪，选中文本即可离线翻译。',
        false, true
      );
    } else if (status === 'after-download' || status === 'downloadable') {
      setLangPackIndicator('downloadable');
      setLangPackStatus(
        '语言包未安装 (en \u2192 ' + targetBCP + ')，需要下载',
        '首次使用需下载语言包（约 200MB，一次性），之后永久离线使用。',
        true, true
      );
    } else if (status === 'unavailable') {
      setLangPackIndicator('unavailable');
      setLangPackStatus(
        '语言对 (en \u2192 ' + targetBCP + ') 暂不支持',
        '当前语言对暂无离线翻译包支持。',
        false, true
      );
    } else {
      setLangPackIndicator('downloadable');
      setLangPackStatus(
        '未知状态: ' + status,
        '',
        true, true
      );
    }
  } catch (e) {
    setLangPackIndicator('error');
    setLangPackStatus(
      '检测失败: ' + e.message,
      '请尝试手动访问 chrome://on-device-translation-internals/ 查看语言包状态。',
      true, true
    );
  }
}

function installLanguagePack() {
  chrome.tabs.create({ url: 'chrome://on-device-translation-internals/' });
}

function checkBuiltInAI() {
  const hasNew = typeof window.Translator !== 'undefined' && typeof window.Translator.create === 'function';
  const hasOld = !!(window.ai?.translator?.create);

  if (hasNew || hasOld) {
    dom.builtInAIStatus.hidden = true;
    checkLanguagePackStatus();
  } else {
    dom.builtInAIStatus.hidden = false;
    dom.builtInAIStatus.dataset.type = 'unavailable';
    dom.builtInAIStatus.textContent =
      'Chrome 内置翻译 API 不可用。请确保：1) Chrome 版本 ≥ 131  2) 已开启 chrome://flags/#translation-api';

    setLangPackIndicator('api-unavailable');
    dom.langPackSection.hidden = false;
    dom.langPackStatusText.textContent = 'API 不可用，无法检测语言包';
    dom.installLangPackBtn.hidden = true;
    dom.checkLangPackBtn.hidden = true;
  }
}

// ==================== 6. API Config ====================

function bindPresetUrls() {
  document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      // 支持 data-target 指定填充的目标输入框（默认文本翻译的 apiBaseUrl）
      const targetId = btn.dataset.target || 'apiBaseUrl';
      const target = document.getElementById(targetId);
      if (target) {
        target.value = btn.dataset.url;
        toast('已设置 API 地址: ' + btn.dataset.url, 'info');
      }
    });
  });
}

function toggleCustomModelInput() {
  dom.customModelGroup.hidden = dom.model.value !== 'custom';
}

function toggleImageCustomModelInput() {
  dom.imageCustomModelGroup.hidden = dom.imageModel.value !== 'custom';
}

/**
 * 通用模型下拉渲染：分组按 group 首次出现顺序生成 optgroup
 * @param {HTMLSelectElement} selectEl
 * @param {Array<{value:string,label:string,group:string}>} options
 */
function renderModelSelect(selectEl, options) {
  if (!selectEl || !Array.isArray(options)) return;
  selectEl.textContent = '';
  const groupEls = new Map();
  options.forEach(function (item) {
    let groupEl = groupEls.get(item.group);
    if (!groupEl) {
      groupEl = document.createElement('optgroup');
      groupEl.label = item.group;
      groupEls.set(item.group, groupEl);
      selectEl.appendChild(groupEl);
    }
    const option = document.createElement('option');
    option.value = item.value;
    option.textContent = item.label;
    groupEl.appendChild(option);
  });
}

/**
 * 渲染文本模型下拉框：唯一数据源为 config.js 的 TEXT_MODEL_OPTIONS
 */
function renderModelOptions() {
  if (typeof TEXT_MODEL_OPTIONS === 'undefined') return;
  renderModelSelect(dom.model, TEXT_MODEL_OPTIONS);
}

/**
 * 渲染图片模型下拉框：唯一数据源为 config.js 的 IMAGE_MODEL_OPTIONS
 * （options.html 不再手写一份相同的 option 列表）
 */
function renderImageModelOptions() {
  if (typeof IMAGE_MODEL_OPTIONS === 'undefined') return;
  renderModelSelect(dom.imageModel, IMAGE_MODEL_OPTIONS);
}

/**
 * 渲染供应商地址胶囊：唯一数据源为 config.js 的 PROVIDER_PRESETS
 * @param {HTMLElement} container
 * @param {string} targetId - 点击后要填充的输入框 id
 */
function renderPresetChips(container, targetId) {
  if (!container || typeof PROVIDER_PRESETS === 'undefined') return;
  container.textContent = '';
  PROVIDER_PRESETS.forEach(function (preset) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset-btn';
    btn.dataset.url = preset.url;
    btn.dataset.target = targetId;
    btn.textContent = preset.label;
    container.appendChild(btn);
  });
}

/**
 * 选中清单内模型时回填它所属供应商的地址（避免模型与地址错配导致 404）
 * 自定义模型的地址由用户自己填，不干预。
 */
function fillBaseUrlForModel(selectEl, options, baseUrlEl) {
  if (!selectEl || !baseUrlEl || !Array.isArray(options)) return;
  const option = options.find(function (item) { return item.value === selectEl.value; });
  if (!option || !option.baseUrl) return;
  if (baseUrlEl.value === option.baseUrl) return;
  baseUrlEl.value = option.baseUrl;
  toast('已切换 API 地址: ' + option.baseUrl, 'info');
}

/**
 * 下拉框只接受清单内的值：历史/手填的未知模型名归入「自定义模型」，
 * 否则 select 会渲染成空白项（用户看不出当前到底用的哪个模型）。
 */
function toSelectableValue(options, value) {
  if (!Array.isArray(options) || !value) return value;
  return options.some(function (item) { return item.value === value; }) ? value : 'custom';
}

async function testApiConnection() {
  const apiKey = dom.apiKey.value.trim();
  const apiBaseUrl = dom.apiBaseUrl.value.trim() || DEFAULT_CONFIG.apiBaseUrl;

  if (!apiKey) {
    toast('请先输入 API 密钥', 'error');
    dom.apiKey.focus();
    return;
  }

  const model = dom.model.value;
  const customModel = dom.customModel.value.trim();
  const actualModel = model === 'custom' ? customModel : model;

  if (!actualModel) {
    toast('请选择或输入模型', 'error');
    return;
  }

  setButtonLoading(dom.testBtn, true);

  try {
    const response = await chrome.runtime.sendMessage({
      action: 'testConnection',
      config: { apiKey, apiBaseUrl }
    });

    if (response && response.success) {
      toast('API 连接成功', 'success');
    } else {
      toast('连接失败: ' + (response?.error || '未知错误'), 'error');
    }
  } catch (error) {
    toast('连接失败: ' + error.message, 'error');
  } finally {
    setButtonLoading(dom.testBtn, false);
  }
}

// ==================== 7. Settings CRUD ====================

// ---- 焦点安全写入 ----
// 外部（其他设置页实例 / content script）改动 storage 时会重新渲染整块 UI，
// 但绝不能覆盖用户正在编辑的控件：document.activeElement 命中的控件直接跳过。
function isFocused(el) {
  return !!el && document.activeElement === el;
}

function applyValue(el, value) {
  if (!el || isFocused(el)) return;
  const next = value === undefined || value === null ? '' : String(value);
  if (el.value !== next) el.value = next;
}

// 下拉框赋值：值不在选项里时该选项会被渲染成空，故先归一成可显示的值
function applySelectValue(el, options, value) {
  if (typeof toSelectableValue === 'function') {
    applyValue(el, toSelectableValue(options, value));
    return;
  }
  applyValue(el, value);
}

function applyChecked(el, checked) {
  if (!el || isFocused(el)) return;
  if (el.checked !== !!checked) el.checked = !!checked;
}

function applyText(el, text) {
  if (!el) return;
  if (el.textContent !== text) el.textContent = text;
}

// 单选组：任一 radio 获得焦点时整组跳过（改一个 checked 会连带清掉另一项，
// 半应用的状态会与用户正在做的选择冲突）
function applyModeRadio(mode) {
  if (isFocused(dom.modeLocal) || isFocused(dom.modeRemote)) return;
  const isLocal = mode === TRANSLATION_MODE.LOCAL;
  if (dom.modeLocal.checked !== isLocal) dom.modeLocal.checked = isLocal;
  if (dom.modeRemote.checked !== !isLocal) dom.modeRemote.checked = !isLocal;
}

// UI 主题单选 + 本页即时预览（点保存才写入 storage、同步到所有网页）
function applyThemeRadio(theme) {
  if (isFocused(dom.themeCandy) || isFocused(dom.themeGlass)) return;
  const isGlass = theme === 'glass';
  if (dom.themeCandy.checked !== !isGlass) dom.themeCandy.checked = !isGlass;
  if (dom.themeGlass.checked !== isGlass) dom.themeGlass.checked = isGlass;
  updateThemePreview(isGlass ? 'glass' : 'candy');
}

function updateThemePreview(theme) {
  document.documentElement.dataset.theme = theme === 'glass' ? 'glass' : 'candy';
}

// 单一渲染入口：初次加载与外部变更都走这里，派生状态（徽章 / 提示）不重复实现
function renderConfig(rawConfig) {
  // 旧模型 ID 一次性迁移（deepseek-chat → deepseek-flash、gpt-4o → 自定义 等）；
  // 与 loadConfig() 读时迁移同一实现（config.js 的 migrateModelConfig，纯函数可测）
  const config = typeof migrateModelConfig === 'function'
    ? migrateModelConfig(rawConfig || {})
    : (rawConfig || {});

  // 文本翻译模型
  applyValue(dom.apiKey, config.apiKey || '');
  applyValue(dom.apiBaseUrl, config.apiBaseUrl || DEFAULT_CONFIG.apiBaseUrl);
  applySelectValue(dom.model, TEXT_MODEL_OPTIONS, config.model || DEFAULT_CONFIG.model);
  applyValue(dom.customModel, config.customModel || '');
  applyValue(dom.targetLanguage, config.targetLanguage || DEFAULT_CONFIG.targetLanguage);
  applyValue(dom.systemPrompt, config.systemPrompt || DEFAULT_CONFIG.systemPrompt);
  applyValue(dom.historyLimit, config.historyLimit !== undefined ? config.historyLimit : DEFAULT_CONFIG.historyLimit);
  applyChecked(dom.disableThinking, config.disableThinking !== undefined ? config.disableThinking : DEFAULT_CONFIG.disableThinking);

  // 图片翻译模型
  applyValue(dom.imageApiKey, config.imageApiKey || '');
  applyValue(dom.imageApiBaseUrl, config.imageApiBaseUrl || DEFAULT_CONFIG.imageApiBaseUrl);
  applySelectValue(dom.imageModel, IMAGE_MODEL_OPTIONS, config.imageModel || DEFAULT_CONFIG.imageModel);
  applyValue(dom.imageCustomModel, config.imageCustomModel || '');
  applyValue(dom.imageSystemPrompt, config.imageSystemPrompt || DEFAULT_CONFIG.imageSystemPrompt);
  toggleImageCustomModelInput();

  applyModeRadio(config.translationMode || DEFAULT_CONFIG.translationMode);
  applyThemeRadio(config.uiTheme || DEFAULT_CONFIG.uiTheme);
  updateModeHint();

  // UI 设置
  const fontSize = config.fontSize || DEFAULT_CONFIG.fontSize;
  applyValue(dom.fontSize, fontSize);
  applyText(dom.fontSizeValue, fontSize + 'px');
  const popupWidth = config.popupWidth || DEFAULT_CONFIG.popupWidth;
  applyValue(dom.popupWidth, popupWidth);
  applyText(dom.popupWidthValue, popupWidth + 'px');
  const popupHeight = config.popupHeight !== undefined ? config.popupHeight : DEFAULT_CONFIG.popupHeight;
  applyValue(dom.popupHeight, popupHeight);
  applyText(dom.popupHeightValue, popupHeight + 'px');
  // 软糖主题迁移：v1.8 及以前的默认深蓝边框在新主题里太突兀（content.js 同步迁移），
  // 没自定义过边框色的用户跟随新默认奶油色
  const LEGACY_POPUP_BORDER = '#1a365d';
  const popupBorderColor = (config.popupBorderColor && config.popupBorderColor !== LEGACY_POPUP_BORDER)
    ? config.popupBorderColor
    : DEFAULT_CONFIG.popupBorderColor;
  applyValue(dom.popupBorderColor, popupBorderColor);
  applyText(dom.popupBorderColorValue, String(popupBorderColor).toUpperCase());
  const popupBorderWidth = config.popupBorderWidth || DEFAULT_CONFIG.popupBorderWidth;
  applyValue(dom.popupBorderWidth, popupBorderWidth);
  applyText(dom.popupBorderWidthValue, popupBorderWidth + 'px');
  applyChecked(dom.showPageTranslateFab, config.showPageTranslateFab || false);
  applyChecked(dom.autoInterceptPdf, config.autoInterceptPdf !== undefined ? config.autoInterceptPdf : DEFAULT_CONFIG.autoInterceptPdf);
  applyChecked(dom.streamOutput, config.streamOutput !== undefined ? config.streamOutput : DEFAULT_CONFIG.streamOutput);
  applyChecked(dom.prefetchTranslation,
    config.prefetchTranslation !== undefined ? config.prefetchTranslation : DEFAULT_CONFIG.prefetchTranslation);
  updatePrefetchAvailability();

  toggleCustomModelInput();
}

/**
 * @param {{quiet?: boolean}} [options] quiet=true 时不弹 toast（外部变更同步用）
 */
async function loadSettings(options) {
  const quiet = !!(options && options.quiet);
  try {
    const config = await chrome.storage.sync.get(DEFAULT_CONFIG);
    renderConfig(config);
  } catch (error) {
    console.error('[AI Translator] Failed to load config:', error);
    if (!quiet) toast('加载配置失败', 'error');
  }
}

async function saveSettings() {
  const translationMode = dom.modeLocal.checked ? TRANSLATION_MODE.LOCAL : TRANSLATION_MODE.REMOTE;

  // parseInt 加 NaN 防御：range 输入一般安全，但若 DOM 被外部脚本篡改或值缺失，
  // parseInt 返回 NaN 会导致 chrome.storage.sync.set 抛错
  function safeParseInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isNaN(n) ? fallback : n;
  }

  const config = {
    // 文本翻译模型
    translationMode,
    // UI 主题
    uiTheme: dom.themeGlass.checked ? 'glass' : 'candy',
    apiKey: dom.apiKey.value.trim(),
    apiBaseUrl: dom.apiBaseUrl.value.trim() || DEFAULT_CONFIG.apiBaseUrl,
    model: dom.model.value,
    customModel: dom.customModel.value.trim(),
    targetLanguage: dom.targetLanguage.value,
    systemPrompt: dom.systemPrompt.value.trim() || DEFAULT_CONFIG.systemPrompt,
    disableThinking: dom.disableThinking.checked,
    // 图片翻译模型
    imageApiKey: dom.imageApiKey.value.trim(),
    imageApiBaseUrl: dom.imageApiBaseUrl.value.trim() || DEFAULT_CONFIG.imageApiBaseUrl,
    imageModel: dom.imageModel.value,
    imageCustomModel: dom.imageCustomModel.value.trim(),
    imageSystemPrompt: dom.imageSystemPrompt.value.trim() || DEFAULT_CONFIG.imageSystemPrompt,
    // UI 设置
    fontSize: safeParseInt(dom.fontSize.value, DEFAULT_CONFIG.fontSize),
    popupWidth: safeParseInt(dom.popupWidth.value, DEFAULT_CONFIG.popupWidth),
    popupHeight: safeParseInt(dom.popupHeight.value, DEFAULT_CONFIG.popupHeight),
    popupBorderColor: dom.popupBorderColor.value,
    popupBorderWidth: safeParseInt(dom.popupBorderWidth.value, DEFAULT_CONFIG.popupBorderWidth),
    showPageTranslateFab: dom.showPageTranslateFab.checked,
    autoInterceptPdf: dom.autoInterceptPdf.checked,
    streamOutput: dom.streamOutput.checked,
    prefetchTranslation: dom.prefetchTranslation.checked,
    historyLimit: safeParseInt(dom.historyLimit.value, DEFAULT_CONFIG.historyLimit),
  };

  if (translationMode === TRANSLATION_MODE.REMOTE && !config.apiKey) {
    toast('远程翻译模式需要配置 API 密钥', 'error');
    dom.apiKey.focus();
    return;
  }

  try {
    await chrome.storage.sync.set(config);
    toast('设置已保存', 'success');
  } catch (error) {
    toast('保存失败: ' + error.message, 'error');
  }
}

async function resetSettings() {
  if (!confirm('确定要重置所有设置为默认值吗？')) return;

  try {
    await chrome.storage.sync.set(DEFAULT_CONFIG);
    await loadSettings();
    toast('已重置为默认设置', 'success');
  } catch (error) {
    toast('重置失败: ' + error.message, 'error');
  }
}

// ==================== 8. UI Controls ====================

function bindRangePreviews() {
  dom.fontSize.addEventListener('input', () => {
    dom.fontSizeValue.textContent = dom.fontSize.value + 'px';
  });
  dom.popupWidth.addEventListener('input', () => {
    dom.popupWidthValue.textContent = dom.popupWidth.value + 'px';
  });
  dom.popupHeight.addEventListener('input', () => {
    dom.popupHeightValue.textContent = dom.popupHeight.value + 'px';
  });
  dom.popupBorderWidth.addEventListener('input', () => {
    dom.popupBorderWidthValue.textContent = dom.popupBorderWidth.value + 'px';
  });
  dom.popupBorderColor.addEventListener('input', () => {
    dom.popupBorderColorValue.textContent = dom.popupBorderColor.value.toUpperCase();
  });
}

async function clearFabCache() {
  setButtonLoading(dom.clearFabCacheBtn, true);
  dom.clearFabCacheBtn.textContent = '正在清除...';

  try {
    // 持久缓存现在存在扩展自己的 chrome.storage.local：删除存储键即可让所有标签页
    // 立即失效（内容脚本监听 onChanged 清空内存镜像），不依赖逐个标签页消息可达。
    const cacheKey = typeof CACHE_STORAGE_KEY === 'string' ? CACHE_STORAGE_KEY : 'translation_cache_v1';
    try {
      await chrome.storage.local.remove(cacheKey);
    } catch (e) {
      console.warn('[AI Translator] Failed to clear persisted cache:', e);
    }

    const tabs = await chrome.tabs.query({});
    let count = 0;
    for (const tab of tabs) {
      try {
        // PDF viewer 等 chrome-extension:// 页面的 page-translate.js 是 <script>
        // 加载的，收不到 tabs.sendMessage，必须走 runtime 广播 + _targetTabId
        // （与 background.js sendTabTrigger 同一套机制）
        if (typeof tab.url === 'string' && tab.url.startsWith('chrome-extension://')) {
          const response = await chrome.runtime.sendMessage({
            action: 'clear-page-translate-cache',
            _targetTabId: tab.id
          });
          if (response && response.success) count++;
        } else {
          await chrome.tabs.sendMessage(tab.id, { action: 'clear-page-translate-cache' });
          count++;
        }
      } catch (e) {
        // 标签页未加载内容脚本，跳过
      }
    }
    toast('已清除翻译缓存（全局生效，覆盖 ' + count + ' 个标签页）', 'success');
  } catch (error) {
    toast('清除缓存失败: ' + error.message, 'error');
  } finally {
    setButtonLoading(dom.clearFabCacheBtn, false);
    dom.clearFabCacheBtn.textContent = '清除选区翻译缓存';
  }
}

/**
 * API 密钥显隐切换
 */
function setupApiKeyToggle() {
  const toggle = document.getElementById('apiKeyToggle');
  if (!toggle) return;
  toggle.addEventListener('click', () => {
    if (dom.apiKey.type === 'password') {
      dom.apiKey.type = 'text';
      toggle.textContent = '\u9690\u85CF';
    } else {
      dom.apiKey.type = 'password';
      toggle.textContent = '\u663E\u793A';
    }
  });
}

// ==================== 8.5 软糖标签页 ====================

// 胶囊标签页切换：pane 显隐由 .is-on 类驱动（CSS: .candy-pane{display:none}）
function setupTabs() {
  const tabs = document.querySelectorAll('.candy-tab');
  const panes = document.querySelectorAll('.candy-pane');
  if (!tabs.length || tabs.length !== panes.length) return;

  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      const key = tab.dataset.tab;
      tabs.forEach(t => {
        const on = t === tab;
        t.classList.toggle('is-on', on);
        t.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      panes.forEach(p => p.classList.toggle('is-on', p.dataset.pane === key));
    });
  });
}

// ==================== 9. Event Binding ====================

function bindEvents() {
  dom.saveBtn.addEventListener('click', saveSettings);
  dom.resetBtn.addEventListener('click', resetSettings);
  dom.testBtn.addEventListener('click', testApiConnection);
  dom.clearFabCacheBtn.addEventListener('click', clearFabCache);
  dom.model.addEventListener('change', () => {
    toggleCustomModelInput();
    fillBaseUrlForModel(dom.model, TEXT_MODEL_OPTIONS, dom.apiBaseUrl);
  });
  dom.imageModel.addEventListener('change', () => {
    toggleImageCustomModelInput();
    fillBaseUrlForModel(dom.imageModel, IMAGE_MODEL_OPTIONS, dom.imageApiBaseUrl);
  });
  dom.installLangPackBtn.addEventListener('click', installLanguagePack);
  dom.checkLangPackBtn.addEventListener('click', checkLanguagePackStatus);

  dom.targetLanguage.addEventListener('change', () => {
    if (dom.modeLocal.checked) checkLanguagePackStatus();
  });

  dom.modeLocal.addEventListener('change', () => {
    updatePrefetchAvailability();
    if (dom.modeLocal.checked) {
      updateModeHint();
      checkLanguagePackStatus();
    }
  });

  dom.modeRemote.addEventListener('change', () => {
    updatePrefetchAvailability();
    if (dom.modeRemote.checked) updateModeHint();
  });

  // 主题预览：点卡片立即换本页皮肤，保存后同步到内容脚本
  [dom.themeCandy, dom.themeGlass].forEach(radio => {
    radio.addEventListener('change', () => {
      updateThemePreview(dom.themeGlass.checked ? 'glass' : 'candy');
    });
  });

  dom.apiKey.addEventListener('input', updateModeHint);
}


// ==================== 10. 外部变更同步 ====================

// 设置可能被其他设置页实例 / content script 写入（例如重置、同步同步）。
// 监听 sync 区变化后复用 loadSettings() 重渲染派生状态（徽章 / 提示 / 未聚焦控件）。
// local 区无需监听：options 页不消费 popupPos（弹窗位置只由 content.js 读写）。
const EXTERNAL_RENDER_DELAY = 80;
let externalRenderTimer = null;

function scheduleExternalRender() {
  if (externalRenderTimer !== null) clearTimeout(externalRenderTimer);
  externalRenderTimer = setTimeout(() => {
    externalRenderTimer = null;
    loadSettings({ quiet: true });
  }, EXTERNAL_RENDER_DELAY);
}

function watchExternalSettings() {
  if (!(chrome?.storage?.onChanged?.addListener)) return;
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync') return;
    if (!changes || Object.keys(changes).length === 0) return;
    scheduleExternalRender();
  });
}

// ==================== 11. Init ====================

// 页头版本号唯一来源：manifest.json（避免 HTML 里写死的版本与真实版本漂移）
function renderVersion() {
  if (!dom.appVersion) return;
  try {
    const version = chrome.runtime.getManifest().version;
    if (version) dom.appVersion.textContent = 'v' + version;
  } catch (error) {
    console.warn('[AI Translator] 读取扩展版本失败:', error);
  }
}

function init() {
  renderVersion();
  renderModelOptions();
  renderImageModelOptions();
  renderPresetChips(dom.textPresetChips, 'apiBaseUrl');
  renderPresetChips(dom.imagePresetChips, 'imageApiBaseUrl');
  setupTabs();
  loadSettings();
  bindPresetUrls();
  bindRangePreviews();
  setupApiKeyToggle();
  bindEvents();
  watchExternalSettings();
  requestAnimationFrame(checkBuiltInAI);
}

document.addEventListener('DOMContentLoaded', init);

console.log('[AI Translator] Options page loaded');
