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
// 「流式输出」开关（默认开）：关闭后与 content.js 一样退回一次性请求 + 一次性渲染
var _streamOutput = true;

// ==================== 流式翻译状态 ====================
// 距底部多少像素以内算“仍贴底”：超出后视为用户主动上滚，新内容不再抢滚动位置
var STREAM_SCROLL_THRESHOLD = 24;
var _stream = { active: false, pinned: true };

// 请求代际：清除/重新翻译/历史回填后，迟到的增量与完成不得写回当前界面
var panelGeneration = RequestGeneration.create();

// 流式长连接：与后台一对一，按请求标识接收「增量 / 完成 / 错误」。
// 建连失败或连接断开时，requestTranslationStream 降级到原有一次性消息通道。
var streamClient = StreamChannel.createClient({
  connect: function () {
    return chrome.runtime.connect({ name: StreamChannel.PORT_NAME });
  }
});

// 在途流式请求句柄（#75 request()：{requestId, promise, cancel()}）：
// 清除/重新翻译/历史回填时 cancel()，让后台真正中止 fetch，而不是只丢迟到消息
var _streamRequest = null;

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
    // 损坏条目（非对象）直接跳过，不拖垮整个历史列表
    if (!item || typeof item !== 'object') continue;
    var rawTime = item.time;
    var d = (typeof rawTime === 'number' || typeof rawTime === 'string') ? new Date(rawTime) : new Date();
    if (isNaN(d.getTime())) d = new Date();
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
      var entry = list[idx];
      if (entry && typeof entry === 'object') {
        // 回填历史时作废在途请求并通知后台真正中止 fetch：
        // 迟到的流式增量不得盖掉用户刚打开的历史译文，也不该继续白烧配额
        panelGeneration.invalidate();
        cancelStreamRequest();
        endStreamView();
        setLoading(false);
        var target = entry.target == null ? '' : String(entry.target);
        var source = entry.source == null ? '' : String(entry.source);
        setResultText(target);
        _resultText = target;
        _resultMode = typeof entry.mode === 'string' ? entry.mode : '';
        // 历史条目回填后，「重新翻译」对这条历史的原文生效
        _lastSource = source;
        dom.btnRetranslate.disabled = false;
        dom.resultArea.hidden = false;
        updateMeta();
        showView('main');
      }
    });
  }
}

function esc(str) {
  if (str === null || typeof str === 'undefined') return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ==================== UI ====================
function setLoading(v) {
  dom.loading.hidden = !v;
  dom.btnTranslate.disabled = v;
  dom.btnTranslate.textContent = v ? '翻译中...' : '翻译';
  // 重新翻译按钮：进行中禁用；空闲时取决于有没有可重试的原文
  dom.btnRetranslate.disabled = v || !_lastSource;
}

function showError(msg, keepResult) {
  dom.error.textContent = msg;
  dom.error.hidden = false;
  // 流式失败时已经长出来的局部译文要留在原处（可复制），只显示错误条
  if (!keepResult) dom.resultArea.hidden = true;
}

function hideError() {
  dom.error.hidden = true;
}

function updateMeta() {
  dom.resultMeta.textContent = _resultMode ? '\u7FFB\u8BD1\u6A21\u5F0F: ' + (MODE_MAP[_resultMode] || _resultMode) : '';
}

// ==================== 流式翻译 ====================

/**
 * 滚动跟随判定：结果区距底部 ≤ 阈值时视为“用户仍贴底”，新内容到达才自动跟随。
 * 用户主动上滚后不再抢滚动位置；滚回底部附近自动恢复跟随。
 */
function shouldFollowOutput(scrollTop, scrollHeight, clientHeight, threshold) {
  var limit = typeof threshold === 'number' ? threshold : STREAM_SCROLL_THRESHOLD;
  return scrollHeight - scrollTop - clientHeight <= limit;
}

/** 结果区文本写入：相同文本不重复写（完成播报只允许一次） */
function setResultText(text) {
  if (dom.resultText.textContent === text) return;
  dom.resultText.textContent = text;
}

/**
 * 进入流式展示：首个增量到达才揭示结果区。
 * 本地/降级路径没有增量，保持“完成后一次性出现”的既有行为（不出现空结果卡）。
 * aria-busy 让读屏在流式期间停止增量播报。
 */
function beginStreamView() {
  _stream.active = true;
  _stream.pinned = true;
  dom.resultArea.hidden = false;
  dom.resultArea.classList.add('sp-result-streaming');
  dom.resultText.setAttribute('aria-busy', 'true');
  dom.resultText.textContent = '';
  dom.resultText.scrollTop = 0;
  dom.resultMeta.textContent = '';
  _resultText = '';
}

/** 增量写入：整段重写（幂等），贴底时才跟随滚动 */
function renderStreamText(text) {
  dom.resultText.textContent = text;
  _resultText = text;
  if (_stream.pinned) dom.resultText.scrollTop = dom.resultText.scrollHeight;
}

/** 结束流式展示：恢复自然高度并解除忙碌（完成写入紧随其后，读屏只播报这一次） */
function endStreamView() {
  _stream.active = false;
  dom.resultArea.classList.remove('sp-result-streaming');
  dom.resultText.removeAttribute('aria-busy');
}

/** 完成态：先解除忙碌再整段写一次；从未进入流式则交给 applyTranslationResult */
function finishStreamView(finalText) {
  if (!_stream.active) return;
  endStreamView();
  dom.resultText.textContent = finalText;
  _resultText = finalText;
}

/** 单次请求的增量写入器：50ms 合并渲染，代际失效后不再落 DOM */
function createStreamWriter(token) {
  var buffer = DeltaBuffer.create({
    interval: 50,
    onRender: function (text) {
      if (!panelGeneration.isCurrent(token)) return;
      if (!_stream.active) beginStreamView();
      renderStreamText(text);
    }
  });
  return {
    onDelta: function (delta) { buffer.push(delta); },
    finish: function (finalText) {
      if (!panelGeneration.isCurrent(token)) {
        buffer.cancel();
        return;
      }
      // 丢弃窗口内未触发的渲染，避免完成后再补写一次
      buffer.cancel();
      finishStreamView(typeof finalText === 'string' ? finalText : buffer.text());
    },
    cancel: function () { buffer.cancel(); },
    text: function () { return buffer.text(); }
  };
}

/** 一次性消息通道：保留给长连接不可用时的降级路径（旧契约） */
function requestTranslationOnce(text) {
  return new Promise(function (resolve, reject) {
    chrome.runtime.sendMessage({ action: 'translate', text: text }, function (response) {
      if (chrome.runtime.lastError) {
        reject(new Error('\u7FFB\u8BD1\u5931\u8D25: ' + chrome.runtime.lastError.message));
        return;
      }
      if (!response || !response.success) {
        reject(new Error(response && response.error ? response.error : '翻译失败'));
        return;
      }
      resolve({ translation: response.translation, mode: response.mode || '' });
    });
  });
}

/**
 * 翻译请求入口：默认走流式长连接，两种情况退回一次性通道——
 *  1) 「流式输出」开关关闭（与 content.js 的旧路径一致）；
 *  2) 传输层失败（建连失败/连接断开）且**尚未渲染任何增量**。
 * 已出现过增量还重发，会在结果区出现重复文本并白烧配额（与 content.js 的 sawDelta 守卫同一条规则）；
 * 后台返回的翻译错误原样抛出，绝不偷偷重发。
 *
 * @returns {{requestId: ?string, promise: Promise, cancel: Function}}
 *          句柄形状与 #75 request() 一致，cancel() 通知后台中止在途 fetch。
 */
function requestTranslationStream(text, onDelta) {
  if (_streamOutput === false) {
    return { requestId: null, promise: requestTranslationOnce(text), cancel: function () {} };
  }
  var sawDelta = false;
  var handle = streamClient.request(text, {
    onDelta: onDelta ? function (delta) {
      sawDelta = true;
      onDelta(delta);
    } : null
  });
  var promise = handle.promise.then(function (response) {
    if (!response || !response.translation) throw new Error('翻译结果为空');
    return { translation: response.translation, mode: response.mode || '' };
  }, function (error) {
    if (!error || error.transport !== true) throw error;
    // 已有半截：保持原样上抛（带 transport 标志），由调用方保留半截 + 报错，绝不重发
    if (sawDelta) throw error;
    return requestTranslationOnce(text);
  });
  // 降级到一次性通道后句柄已结算，cancel() 是空操作（该请求靠代际丢弃结果）
  return { requestId: handle.requestId, promise: promise, cancel: handle.cancel };
}

/** 中止在途流式请求：通知后台停掉 fetch，并清掉本地句柄 */
function cancelStreamRequest() {
  var handle = _streamRequest;
  if (!handle) return;
  _streamRequest = null;
  try {
    handle.cancel();
  } catch (e) {
    // 连接已断开：后台侧随断连清理
  }
}

/**
 * 翻译/重新翻译共用的入口：流式渲染 → 成功落盘 / 失败保留局部译文。
 * 代际失效（清除、新的翻译、历史回填）后，在途结果不再写回界面。
 */
function runTranslation(text) {
  // 上一轮在途请求先中止：两路增量不得抢同一块结果区（也避免后台白烧配额）
  cancelStreamRequest();
  hideError();
  setLoading(true);
  // 上一轮的流式状态归零：旧译文保留到首个增量到达
  _stream.active = false;
  _stream.pinned = true;
  // 请求进行中就记下原文：失败后「重新翻译」可对同一条原文重试
  _lastSource = text;

  var token = panelGeneration.begin();
  var writer = createStreamWriter(token);
  var request = requestTranslationStream(text, writer.onDelta);
  _streamRequest = request;

  // 本次结算（完成/失败/取消）后清句柄；已被新一轮请求取代时不动新句柄
  function settled() {
    if (_streamRequest === request) _streamRequest = null;
  }

  request.promise.then(function (response) {
    settled();
    if (!panelGeneration.isCurrent(token)) return;
    setLoading(false);
    writer.finish(response.translation);
    applyTranslationResult(text, response);
  }).catch(function (error) {
    settled();
    if (!panelGeneration.isCurrent(token)) return;
    setLoading(false);
    // 先取出 50ms 合并窗口内尚未落 DOM 的增量，再取消缓冲（cancel 会丢弃待触发渲染）
    var buffered = writer.text();
    writer.cancel();
    var message = error && error.message ? error.message : '翻译失败';
    // 半截保留优先级：error.partial（可能比已渲染的更完整）> 缓冲区增量 > 已渲染增量
    var partial = error && typeof error.partial === 'string' ? error.partial.trim() : '';
    var bufferedText = typeof buffered === 'string' ? buffered : '';
    var localText = partial || bufferedText;
    var hasLocalText = localText.trim() !== '';
    var keepPartial = _stream.active || hasLocalText;
    if (keepPartial) {
      endStreamView();
      dom.resultArea.hidden = false;
      if (hasLocalText) {
        setResultText(localText);
        _resultText = localText;
      }
    }
    showError(message, keepPartial);
  });
}

// ==================== 翻译入口 ====================
function doTranslate() {
  var text = dom.inputText.value.trim();
  if (!text) return;
  runTranslation(text);
}

// ==================== 结果落盘 ====================
// 翻译/重新翻译共用的成功路径：更新结果区、指示器、历史，并记录可重试的原文
function applyTranslationResult(text, response) {
  // 流式完成时 finishStreamView 已整段写过一次，这里不得重复写（读屏会再播报一次）
  setResultText(response.translation);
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
  runTranslation(text);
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
  // 作废在途请求：迟到的增量/完成不得写回已清空的界面
  panelGeneration.invalidate();
  // 并通知后台真正中止 fetch（已放弃的请求不该继续消耗配额）
  cancelStreamRequest();
  endStreamView();
  setLoading(false);
  dom.inputText.value = '';
  dom.resultArea.hidden = true;
  dom.resultText.textContent = '';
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
  if (!promise) {
    // 无配置来源：保持隐藏，不凭默认空配置误报「已降级」
    if (dom.engineIndicator) dom.engineIndicator.hidden = true;
    return Promise.resolve();
  }
  return Promise.resolve(promise).then(function (config) {
    if (!config || typeof config !== 'object') {
      if (dom.engineIndicator) dom.engineIndicator.hidden = true;
      return;
    }
    _historyLimit = (config && config.historyLimit) || 300;
    _streamOutput = config && config.streamOutput !== false;
    // UI 主题：挂在 <html> 上，sidepanel.css 按 [data-theme="glass"] 换肤
    document.documentElement.dataset.theme = config && config.uiTheme === 'glass' ? 'glass' : 'candy';
    applyEngineConfig(config);
  }).catch(function (e) {
    // 配置读取失败：保持隐藏（确定状态），不得凭默认空配置误报「已降级」
    if (dom.engineIndicator) dom.engineIndicator.hidden = true;
    console.warn('[SidePanel] 配置加载失败:', e && e.message ? e.message : e);
  });
}

// ==================== 初始化 ====================
function init() {
  // 配置异步加载完成前不得渲染引擎指示器：远程有 Key 的用户首屏会先闪「已降级」
  if (dom.engineIndicator) dom.engineIndicator.hidden = true;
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
    // 「流式输出」开关：下一次请求即时生效（关闭后走一次性通道）
    if (changes.streamOutput) {
      _streamOutput = changes.streamOutput.newValue !== false;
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

  bindEngineIndicator();

  showView('main');
  dom.resultArea.hidden = true;
  dom.loading.hidden = true;
  dom.error.hidden = true;

  dom.btnTranslate.addEventListener('click', doTranslate);
  dom.btnRetranslate.addEventListener('click', doRetranslate);
  dom.btnCopy.addEventListener('click', doCopy);
  dom.btnClear.addEventListener('click', doClear);

  // 流式期间记录用户是否仍贴底：上滚即停止自动跟随，滚回底部附近恢复
  dom.resultText.addEventListener('scroll', function () {
    if (!_stream.active) return;
    _stream.pinned = shouldFollowOutput(
      dom.resultText.scrollTop,
      dom.resultText.scrollHeight,
      dom.resultText.clientHeight
    );
  });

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
