/**
 * 侧边栏翻译 - Side Panel
 * 双视图：主视图(翻译) + 历史视图(完整列表)
 */

// ==================== DOM ====================
var dom = {
  viewMain: document.getElementById('viewMain'),
  viewHistory: document.getElementById('viewHistory'),
  inputText: document.getElementById('inputText'),
  btnTranslate: document.getElementById('btnTranslate'),
  btnRetranslate: document.getElementById('btnRetranslate'),
  btnCopy: document.getElementById('btnCopy'),
  btnClear: document.getElementById('btnClear'),
  btnShowHistory: document.getElementById('btnShowHistory'),
  btnBack: document.getElementById('btnBack'),
  resultArea: document.getElementById('resultArea'),
  resultText: document.getElementById('resultText'),
  resultMeta: document.getElementById('resultMeta'),
  loading: document.getElementById('loadingIndicator'),
  error: document.getElementById('errorMsg'),
  historyList: document.getElementById('historyList'),
  btnClearHistory: document.getElementById('btnClearHistory'),
  engineIndicator: document.getElementById('engineIndicator'),
};

var MODE_MAP = { local: '\u672C\u5730AI', remote: '\u8FDC\u7A0BAPI' };
var _resultText = '';
var _resultMode = '';
var _lastSource = '';
var _historyLimit = 300;

// 引擎指示器：配置侧（偏好）+ 响应侧（实际）
var _engineState = {
  translationMode: 'remote',
  apiKey: '',
  model: '',
  customModel: ''
};
// 后台响应里的 mode（本次翻译实际生效的引擎），优先于配置推导
var _engineOverride = '';

// ==================== 视图切换 ====================
function showView(name) {
  dom.viewMain.hidden = (name !== 'main');
  dom.viewHistory.hidden = (name !== 'history');
}

// ==================== 历史管理 ====================
function getHistory() {
  try {
    var data = localStorage.getItem('sidepanel_history');
    return data ? JSON.parse(data) : [];
  } catch (e) { return []; }
}

function saveHistory(h) {
  try {
    if (h.length > _historyLimit) h = h.slice(-_historyLimit);
    localStorage.setItem('sidepanel_history', JSON.stringify(h));
  } catch (e) { console.warn('[SidePanel] \u4FDD\u5B58\u5386\u53F2\u5931\u8D25:', e); }
}

function addHistory(src, tgt, mode) {
  var h = getHistory();
  h.push({ source: src, target: tgt, mode: mode, time: Date.now() });
  saveHistory(h);
}

function formatDateHeader(d) {
  if (isNaN(d.getTime())) d = new Date();
  var now = new Date();
  var today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  var day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  var diffDays = Math.round((today - day) / 86400000);
  if (diffDays === 0) return '\u4ECA\u5929';
  if (diffDays === 1) return '\u6628\u5929';
  if (d.getFullYear() === now.getFullYear()) {
    return (d.getMonth() + 1) + '\u6708' + d.getDate() + '\u65E5';
  }
  return d.getFullYear() + '\u5E74' + (d.getMonth() + 1) + '\u6708' + d.getDate() + '\u65E5';
}

function renderHistory() {
  var h = getHistory();
  if (h.length === 0) {
    dom.historyList.innerHTML = '<div class="sp-history-empty">\u6682\u65E0\u7FFB\u8BD1\u8BB0\u5F55</div>';
    return;
  }
  var html = '';
  var lastHeader = null;
  for (var i = h.length - 1; i >= 0; i--) {
    var item = h[i];
    var d = new Date(item.time);
    var header = formatDateHeader(d);
    if (header !== lastHeader) {
      html += '<div class="sp-history-date">' + header + '</div>';
      lastHeader = header;
    }
    var ts = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    html += '<div class="sp-history-item" data-idx="' + i + '">' +
      '<div class="sp-history-source">' + esc(item.source) + '</div>' +
      '<div class="sp-history-target">' + esc(item.target) + '</div>' +
      '<div class="sp-history-time">' + ts + '</div>' +
      '</div>';
  }
  dom.historyList.innerHTML = html;

  // 点击历史条目 → 回到主视图，填充结果框
  var items = dom.historyList.querySelectorAll('.sp-history-item');
  for (var j = 0; j < items.length; j++) {
    items[j].addEventListener('click', function () {
      var idx = parseInt(this.dataset.idx, 10);
      var list = getHistory();
      if (list[idx]) {
        dom.resultText.textContent = list[idx].target;
        _resultText = list[idx].target;
        _resultMode = list[idx].mode || '';
        // 历史条目回填后，「重新翻译」对这条历史的原文生效
        _lastSource = list[idx].source;
        dom.btnRetranslate.disabled = false;
        dom.resultArea.hidden = false;
        updateMeta();
        showView('main');
      }
    });
  }
}

function esc(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ==================== UI ====================
function setLoading(v) {
  dom.loading.hidden = !v;
  dom.btnTranslate.disabled = v;
  dom.btnTranslate.textContent = v ? '翻译中...' : '翻译';
  // 重新翻译按钮：进行中禁用；空闲时取决于有没有可重试的原文
  dom.btnRetranslate.disabled = v || !_lastSource;
}

function showError(msg) {
  dom.error.textContent = msg;
  dom.error.hidden = false;
  dom.resultArea.hidden = true;
}

function hideError() {
  dom.error.hidden = true;
}

function updateMeta() {
  dom.resultMeta.textContent = _resultMode ? '\u7FFB\u8BD1\u6A21\u5F0F: ' + (MODE_MAP[_resultMode] || _resultMode) : '';
}

// ==================== 翻译 ====================
function doTranslate() {
  hideError();
  var text = dom.inputText.value.trim();
  if (!text) return;

  setLoading(true);

  chrome.runtime.sendMessage({ action: 'translate', text: text }, function (response) {
    setLoading(false);
    if (chrome.runtime.lastError) {
      showError('\u7FFB\u8BD1\u5931\u8D25: ' + chrome.runtime.lastError.message);
      return;
    }
    if (!response || !response.success) {
      showError(response && response.error ? response.error : '翻译失败');
      return;
    }
    applyTranslationResult(text, response);
  });
}

// ==================== 结果落盘 ====================
// 翻译/重新翻译共用的成功路径：更新结果区、指示器、历史，并记录可重试的原文
function applyTranslationResult(text, response) {
  dom.resultText.textContent = response.translation;
  _resultText = response.translation;
  _resultMode = response.mode || '';
  // 用后台返回的实际模式刷新指示器（可能与本机配置推导的结果不同）
  applyEngineOverride(response.mode);
  dom.resultArea.hidden = false;
  updateMeta();
  addHistory(text, response.translation, response.mode || '');
  _lastSource = text;
  dom.btnRetranslate.disabled = false;
}

// ==================== 重新翻译 ====================
// 对当前结果的原文再翻一次；后台不缓存翻译结果，每次都真实重新请求。
// 优先用结果对应的原文：用户可能已改动/清空输入框，不能重试错对象
function doRetranslate() {
  var text = _lastSource || dom.inputText.value.trim();
  if (!text) return;
  hideError();
  setLoading(true);
  chrome.runtime.sendMessage({ action: 'translate', text: text }, function (response) {
    setLoading(false);
    if (chrome.runtime.lastError) {
      showError('翻译失败: ' + chrome.runtime.lastError.message);
      return;
    }
    if (!response || !response.success) {
      showError(response && response.error ? response.error : '翻译失败');
      return;
    }
    applyTranslationResult(text, response);
  });
}

// ==================== 复制 ====================
function doCopy() {
  if (!_resultText) return;
  navigator.clipboard.writeText(_resultText).catch(function () {
    try {
      var ta = document.createElement('textarea');
      ta.value = _resultText;
      ta.style.cssText = 'position:fixed;left:-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    } catch (e) { console.warn('[SidePanel] \u590D\u5236\u5931\u8D25:', e); }
  });
}

// ==================== 清除 ====================
function doClear() {
  dom.inputText.value = '';
  dom.resultArea.hidden = true;
  _resultText = '';
  _resultMode = '';
  _lastSource = '';
  dom.btnRetranslate.disabled = true;
  _engineOverride = '';
  renderEngineIndicator();
  hideError();
  dom.inputText.focus();
}

// ==================== 快捷键 ====================
function handleKeydown(e) {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    doTranslate();
  }
  if (e.key === 'Escape') {
    dom.inputText.focus();
  }
}

// ==================== 引擎指示器 ====================
// 三种状态（全部中文文案）：
//   local    → 本地离线
//   remote   → 远程 · <model>
//   degraded → 已降级：缺少 API 密钥，使用本地离线（可点击打开设置页）
function engineModelLabel() {
  var model = _engineState.model || '';
  if (model === 'custom') {
    return _engineState.customModel || '\u81EA\u5B9A\u4E49\u6A21\u578B';
  }
  return model || '\u672A\u77E5\u6A21\u578B';
}

// 实际引擎：优先后台响应，其次配置推导（remote 无密钥 → 降级 local）
function engineStatus() {
  var prefLocal = _engineState.translationMode === 'local';
  var hasKey = !!(_engineState.apiKey || '').trim();
  var effective = _engineOverride || (prefLocal ? 'local' : (hasKey ? 'remote' : 'local'));
  if (effective === 'local') return prefLocal ? 'local' : 'degraded';
  return 'remote';
}

function renderEngineIndicator() {
  if (!dom.engineIndicator) return;
  var state = engineStatus();

  if (state === 'degraded') {
    dom.engineIndicator.textContent = '\u5DF2\u964D\u7EA7\uFF1A\u7F3A\u5C11 API \u5BC6\u94A5\uFF0C\u4F7F\u7528\u672C\u5730\u79BB\u7EBF';
    dom.engineIndicator.title = '\u70B9\u51FB\u6253\u5F00\u8BBE\u7F6E\u9875\u914D\u7F6E API \u5BC6\u94A5';
    dom.engineIndicator.setAttribute('role', 'button');
    dom.engineIndicator.setAttribute('tabindex', '0');
  } else if (state === 'remote') {
    dom.engineIndicator.textContent = '\u8FDC\u7A0B \u00B7 ' + engineModelLabel();
    dom.engineIndicator.removeAttribute('title');
    dom.engineIndicator.setAttribute('role', 'status');
    dom.engineIndicator.removeAttribute('tabindex');
  } else {
    dom.engineIndicator.textContent = '\u672C\u5730\u79BB\u7EBF';
    dom.engineIndicator.removeAttribute('title');
    dom.engineIndicator.setAttribute('role', 'status');
    dom.engineIndicator.removeAttribute('tabindex');
  }

  dom.engineIndicator.dataset.mode = state;
  dom.engineIndicator.hidden = false;
}

function openOptionsFromEngine() {
  if (!dom.engineIndicator || dom.engineIndicator.dataset.mode !== 'degraded') return;
  try {
    chrome.runtime.openOptionsPage();
  } catch (e) {
    console.warn('[SidePanel] \u6253\u5F00\u8BBE\u7F6E\u9875\u5931\u8D25:', e);
  }
}

function bindEngineIndicator() {
  if (!dom.engineIndicator) return;
  dom.engineIndicator.addEventListener('click', openOptionsFromEngine);
  dom.engineIndicator.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openOptionsFromEngine();
    }
  });
}

function applyEngineConfig(config) {
  config = config || {};
  _engineState.translationMode = config.translationMode === 'local' ? 'local' : 'remote';
  _engineState.apiKey = config.apiKey || '';
  _engineState.model = config.model || '';
  _engineState.customModel = config.customModel || '';
  _engineOverride = '';
  renderEngineIndicator();
}

// 后台响应里的 mode：'local' / 'remote'（其他值忽略，保留当前指示）
function applyEngineOverride(mode) {
  if (mode !== 'local' && mode !== 'remote') return;
  _engineOverride = mode;
  renderEngineIndicator();
}

function loadPanelConfig() {
  var promise = null;
  try {
    if (typeof window.loadConfig === 'function') {
      promise = window.loadConfig();
    } else if (chrome && chrome.storage && chrome.storage.sync) {
      // 默认值唯一来源：config.js 的 DEFAULT_CONFIG（不在调用方重复声明）
      promise = chrome.storage.sync.get(typeof DEFAULT_CONFIG === 'object' ? DEFAULT_CONFIG : null);
    }
  } catch (e) {
    console.warn('[SidePanel]', e);
  }
  if (!promise) return;
  Promise.resolve(promise).then(function (config) {
    _historyLimit = (config && config.historyLimit) || 300;
    // UI 主题：挂在 <html> 上，sidepanel.css 按 [data-theme="glass"] 换肤
    document.documentElement.dataset.theme = config && config.uiTheme === 'glass' ? 'glass' : 'candy';
    applyEngineConfig(config);
  }).catch(function () {});
}

// ==================== 初始化 ====================
function init() {
  // 读取配置：历史上限 + 引擎指示器
  loadPanelConfig();

  // 设置页/其他上下文修改后即时同步：历史上限与引擎指示器
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'sync') return;
    if (changes.historyLimit) {
      _historyLimit = changes.historyLimit.newValue || 300;
    }
    if (changes.uiTheme) {
      document.documentElement.dataset.theme = changes.uiTheme.newValue === 'glass' ? 'glass' : 'candy';
    }
    var engineChanged = false;
    ['translationMode', 'apiKey', 'model', 'customModel'].forEach(function (key) {
      if (changes[key]) {
        _engineState[key] = changes[key].newValue === undefined ? '' : changes[key].newValue;
        engineChanged = true;
      }
    });
    if (engineChanged) {
      _engineOverride = '';
      renderEngineIndicator();
    }
  });

  renderEngineIndicator();
  bindEngineIndicator();

  showView('main');
  dom.resultArea.hidden = true;
  dom.loading.hidden = true;
  dom.error.hidden = true;

  dom.btnTranslate.addEventListener('click', doTranslate);
  dom.btnRetranslate.addEventListener('click', doRetranslate);
  dom.btnCopy.addEventListener('click', doCopy);
  dom.btnClear.addEventListener('click', doClear);

  dom.btnShowHistory.addEventListener('click', function () {
    renderHistory();
    showView('history');
  });

  dom.btnBack.addEventListener('click', function () {
    showView('main');
  });

  var clearHistoryTimer = null;
  dom.btnClearHistory.addEventListener('click', function () {
    // 侧边栏中 window.confirm() 会被 Chrome 静默拦截，改用两次点击确认
    if (dom.btnClearHistory.dataset.armed) {
      if (clearHistoryTimer !== null) {
        clearTimeout(clearHistoryTimer);
        clearHistoryTimer = null;
      }
      delete dom.btnClearHistory.dataset.armed;
      dom.btnClearHistory.textContent = '\u6E05\u7A7A';
      localStorage.removeItem('sidepanel_history');
      renderHistory();
      return;
    }
    dom.btnClearHistory.dataset.armed = '1';
    dom.btnClearHistory.textContent = '\u518D\u70B9\u4E00\u6B21\u786E\u8BA4\u6E05\u7A7A';
    clearHistoryTimer = setTimeout(function () {
      delete dom.btnClearHistory.dataset.armed;
      dom.btnClearHistory.textContent = '\u6E05\u7A7A';
      clearHistoryTimer = null;
    }, 3000);
  });

  dom.inputText.addEventListener('keydown', handleKeydown);
  dom.inputText.focus();
}

if (document.readyState === 'complete' || document.readyState === 'interactive') {
  init();
} else {
  document.addEventListener('DOMContentLoaded', init);
}
