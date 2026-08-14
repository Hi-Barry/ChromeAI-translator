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
  btnCopy: document.getElementById('btnCopy'),
  btnClear: document.getElementById('btnClear'),
  btnShowHistory: document.getElementById('btnShowHistory'),
  btnBack: document.getElementById('btnBack'),
  resultArea: document.getElementById('resultArea'),
  resultText: document.getElementById('resultText'),
  resultMeta: document.getElementById('resultMeta'),
  loading: document.getElementById('loadingIndicator'),
  error: document.getElementById('errorMsg'),
  modeBadge: document.getElementById('modeBadge'),
  historyList: document.getElementById('historyList'),
  btnClearHistory: document.getElementById('btnClearHistory'),
};

var MODE_MAP = { local: '\u672C\u5730AI', remote: '\u8FDC\u7A0BAPI' };
var _resultText = '';
var _resultMode = '';
var _historyLimit = 300;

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
  dom.btnTranslate.textContent = v ? '\u7FFB\u8BD1\u4E2D...' : '\u7FFB\u8BD1';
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

function updateModeBadge() {
  try {
    if (typeof window.loadConfig === 'function') {
      window.loadConfig().then(function (config) {
        var mode = (typeof window.getEffectiveMode === 'function')
          ? window.getEffectiveMode(config)
          : (config.translationMode || 'remote');
        dom.modeBadge.textContent = MODE_MAP[mode] || mode;
      }).catch(function () {
        dom.modeBadge.textContent = '\u8FDC\u7A0B';
      });
    } else {
      dom.modeBadge.textContent = '\u8FDC\u7A0B';
    }
  } catch (e) {
    dom.modeBadge.textContent = '\u8FDC\u7A0B';
  }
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
      showError(response && response.error ? response.error : '\u7FFB\u8BD1\u5931\u8D25');
      return;
    }
    dom.resultText.textContent = response.translation;
    _resultText = response.translation;
    _resultMode = response.mode || '';
    dom.resultArea.hidden = false;
    updateMeta();
    addHistory(text, response.translation, response.mode || '');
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

// ==================== 初始化 ====================
function init() {
  try { updateModeBadge(); } catch (e) { console.error('[SidePanel]', e); }

  // 读取历史上限配置（默认 300）
  try {
    if (typeof window.loadConfig === 'function') {
      window.loadConfig().then(function (config) {
        _historyLimit = config.historyLimit || 300;
      }).catch(function () {});
    }
  } catch (e) { console.error('[SidePanel]', e); }

  // 设置页修改后即时同步上限
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area === 'sync' && changes.historyLimit) {
      _historyLimit = changes.historyLimit.newValue || 300;
    }
  });

  showView('main');
  dom.resultArea.hidden = true;
  dom.loading.hidden = true;
  dom.error.hidden = true;

  dom.btnTranslate.addEventListener('click', doTranslate);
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
