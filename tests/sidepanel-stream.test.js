/**
 * 侧边栏流式翻译（ticket #76）
 *
 * 侧边栏是扩展页、没有既有单测设施，这里用轻量 DOM 桩在 node:vm 里加载真实的
 * sidepanel.js（连同 real 的 request-generation / delta-buffer / stream-channel
 * 共享模块），从「长连接端口」这个公共接缝驱动翻译，只断言外部可观察行为：
 *   - 首个增量到达前不出现空结果卡；增量期间结果区限高（sp-result-streaming）+ 忙碌
 *   - 完成时先解除忙碌再整段写一次（读屏只播报一次）
 *   - 流式中上滚不被拉回底部，滚回底部附近恢复跟随
 *   - 错误保留已显示的局部译文、恢复自然高度；长连接不可用时降级一次性通道
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==================== 轻量 DOM 桩 ====================

function makeElement(id) {
  const writes = [];
  let text = '';
  const el = {
    id,
    writes,
    hidden: false,
    disabled: false,
    value: '',
    title: '',
    dataset: {},
    listeners: Object.create(null),
    attrs: Object.create(null),
    classes: new Set(),
    style: {},
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    focused: false,
    classList: {
      add: (c) => el.classes.add(c),
      remove: (c) => el.classes.delete(c),
      contains: (c) => el.classes.has(c),
    },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    getAttribute(k) { return k in el.attrs ? el.attrs[k] : null; },
    removeAttribute(k) { delete el.attrs[k]; },
    hasAttribute(k) { return k in el.attrs; },
    addEventListener(type, fn) { (el.listeners[type] || (el.listeners[type] = [])).push(fn); },
    querySelectorAll() { return []; },
    appendChild(child) { return child; },
    remove() {},
    focus() { el.focused = true; },
    contains() { return false; },
  };
  Object.defineProperty(el, 'textContent', {
    get: () => text,
    set: (v) => {
      text = String(v);
      // 记录每次写入时的忙碌状态：完成播报必须是「忙碌已解除后的唯一一次写入」
      writes.push({ value: text, busy: el.attrs['aria-busy'] || null });
    },
  });
  return el;
}

function createDocument() {
  const elements = new Map();
  return {
    readyState: 'loading',
    documentElement: { dataset: {}, setAttribute() {}, removeAttribute() {} },
    body: makeElement('body'),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    addEventListener() {},
    createElement(tag) { return makeElement(tag); },
    querySelectorAll() { return []; },
  };
}

function createLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
}

// ==================== 加载侧边栏脚本 ====================

function loadSidePanel(options) {
  const config = (options && options.config) || {};
  const doc = createDocument();
  const localStorage = createLocalStorage();

  const port = {
    posted: [],
    name: 'ai-translator-stream',
    onMessage: { addListener: (fn) => { port._message = fn; } },
    onDisconnect: { addListener: (fn) => { port._disconnect = fn; } },
    postMessage(msg) { port.posted.push(msg); },
    disconnect() {},
    emit(msg) { if (port._message) port._message(msg); },
  };

  const chrome = {
    __sent: [],
    __reply: null,
    __connectThrows: false,
    runtime: {
      lastError: null,
      connect() {
        if (chrome.__connectThrows) throw new Error('no runtime');
        return port;
      },
      sendMessage(msg, cb) {
        chrome.__sent.push(msg);
        if (typeof cb === 'function') cb(chrome.__reply);
      },
      openOptionsPage() {},
    },
    storage: {
      sync: { get: async (defaults) => Object.assign({}, defaults, config) },
      local: { get: async () => ({}) },
      onChanged: { addListener() {} },
    },
  };

  const sandbox = {
    document: doc,
    chrome,
    localStorage,
    navigator: { clipboard: { writeText: async () => {} } },
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const file of ['request-generation.js', 'delta-buffer.js', 'stream-channel.js']) {
    vm.runInContext(read(file), sandbox, { filename: file });
  }
  vm.runInContext(read('sidepanel.js'), sandbox, { filename: 'sidepanel.js' });
  // 侧边栏页面加载完就 init（HTML 里 resultArea/loading/error 初始 hidden，scroll 监听在 init 绑定）
  sandbox.init();

  return { sandbox, port, chrome, doc };
}

/**
 * 启动一次翻译，返回长连接上的请求消息。
 * 客户端建连是异步的（ensurePort() 用 promise 承载建连/重连退避），请求消息在
 * 微任务里才 postMessage，所以这里等一个宏任务再取。
 */
async function start(sandbox, port, text) {
  sandbox.runTranslation(text || 'hello world');
  await sleep(0);
  const req = port.posted[port.posted.length - 1];
  assert.ok(req && req.type === 'translate', '必须通过长连接发起翻译请求');
  return req;
}

// ==================== 滚动跟随（纯逻辑） ====================

test('侧边栏滚动跟随：贴底跟随，向上滚开后停止，滚回底部附近恢复', () => {
  const { sandbox } = loadSidePanel();
  const follow = sandbox.shouldFollowOutput;
  assert.strictEqual(typeof follow, 'function', '必须抽出可测的滚动跟随判定');

  assert.strictEqual(follow(800, 1000, 200), true, '贴底（距底 0）应跟随');
  assert.strictEqual(follow(790, 1000, 200), true, '距底 10px 在阈值内应继续跟随');
  assert.strictEqual(follow(600, 1000, 200), false, '用户上滚 200px 后不得抢滚动位置');
  assert.strictEqual(follow(770, 1000, 200), false, '距底 30px 超出阈值，视为已滚开');
  assert.strictEqual(follow(785, 1000, 200), true, '滚回距底 15px 后恢复跟随');
  assert.strictEqual(follow(0, 120, 200), true, '内容比视口短时始终贴底');
});

// ==================== 流式渲染生命周期 ====================

test('流式：首个增量才揭示结果区，完成时解除忙碌后整段写一次', async () => {
  const { sandbox, port } = loadSidePanel();
  const area = sandbox.dom.resultArea;
  const textEl = sandbox.dom.resultText;

  const req = await start(sandbox, port, 'hello');
  // 还没有增量：不得出现空结果卡
  assert.strictEqual(area.hidden, true, '首个增量到达前不得揭示空结果区');
  assert.strictEqual(area.classList.contains('sp-result-streaming'), false);

  port.emit({ type: 'delta', requestId: req.requestId, delta: '你' });
  await sleep(80); // 50ms 合并窗口

  assert.strictEqual(area.hidden, false, '首个增量到达即揭示结果区');
  assert.strictEqual(area.classList.contains('sp-result-streaming'), true, '流式期间结果区必须带限高标记');
  assert.strictEqual(textEl.getAttribute('aria-busy'), 'true', '流式期间 live region 必须标记忙碌');
  assert.strictEqual(textEl.textContent, '你', '增量必须写入结果区');
  assert.strictEqual(sandbox._resultText, '你', '局部译文也要进 _resultText（流式中可复制）');
  assert.ok(textEl.writes.length >= 1);
  assert.ok(textEl.writes.every((w) => w.busy === 'true'), '完成前的写入都发生在忙碌期，不得播报');

  port.emit({ type: 'done', requestId: req.requestId, translation: '你好', mode: 'remote' });
  await sleep(20);

  assert.strictEqual(area.classList.contains('sp-result-streaming'), false, '完成后必须恢复自然高度');
  assert.strictEqual(textEl.getAttribute('aria-busy'), null, '完成后必须解除忙碌');
  assert.strictEqual(textEl.textContent, '你好', '完成时整段写入最终译文');

  const finalWrites = textEl.writes.filter((w) => w.busy === null && w.value === '你好');
  assert.strictEqual(finalWrites.length, 1, '完成播报只允许一次（applyTranslationResult 不得重复写）');
  assert.strictEqual(textEl.writes[textEl.writes.length - 1].busy, null);
  assert.strictEqual(textEl.writes[textEl.writes.length - 1].value, '你好');

  // 既有成功路径不受影响：历史、模式、重新翻译
  assert.strictEqual(sandbox.dom.resultArea.hidden, false);
  assert.strictEqual(sandbox.dom.loading.hidden, true, '完成时关闭加载态');
  assert.strictEqual(sandbox.dom.btnTranslate.disabled, false);
  assert.strictEqual(sandbox.dom.btnRetranslate.disabled, false);
  assert.match(sandbox.dom.resultMeta.textContent, /远程API/);
  const history = JSON.parse(sandbox.localStorage.getItem('sidepanel_history') || '[]');
  assert.strictEqual(history.length, 1);
  assert.strictEqual(history[0].source, 'hello');
  assert.strictEqual(history[0].target, '你好');
});

// ==================== 不产生空结果卡 ====================

test('非流式完成（本地/降级）：无增量时不揭示空卡，完成时写一次', async () => {
  const { sandbox, port } = loadSidePanel();
  const area = sandbox.dom.resultArea;
  const textEl = sandbox.dom.resultText;

  const req = await start(sandbox, port, 'hello');
  port.emit({ type: 'done', requestId: req.requestId, translation: '你好', mode: 'local' });
  await sleep(20);

  assert.strictEqual(area.hidden, false);
  assert.strictEqual(textEl.textContent, '你好');
  assert.strictEqual(textEl.writes.length, 1, '无增量时只写一次最终译文');
});

// ==================== 滚动跟随接线 ====================

test('流式：贴底自动跟随；上滚后不被拉回；滚回底部附近恢复跟随', async () => {
  const { sandbox, port } = loadSidePanel();
  const textEl = sandbox.dom.resultText;

  const req = await start(sandbox, port, 'hello');
  textEl.clientHeight = 100;
  textEl.scrollHeight = 100;
  port.emit({ type: 'delta', requestId: req.requestId, delta: '一' });
  await sleep(80);
  assert.strictEqual(textEl.scrollTop, 100, '贴底时新内容到达应跟随到底部');

  // 内容变长，用户主动上滚
  textEl.scrollHeight = 300;
  textEl.scrollTop = 50;
  textEl.listeners.scroll[0]();

  port.emit({ type: 'delta', requestId: req.requestId, delta: '二' });
  await sleep(80);
  assert.strictEqual(textEl.scrollTop, 50, '用户上滚后不得被自动拉回底部');

  // 用户滚回底部附近（距底 20px ≤ 阈值）
  textEl.scrollTop = 280;
  textEl.listeners.scroll[0]();
  textEl.scrollHeight = 320;
  port.emit({ type: 'delta', requestId: req.requestId, delta: '三' });
  await sleep(80);
  assert.strictEqual(textEl.scrollTop, 320, '滚回底部附近后恢复跟随');
});

// ==================== 错误路径 ====================

test('流式错误：保留已显示的局部译文，错误写进既有错误区并恢复自然高度', async () => {
  const { sandbox, port } = loadSidePanel();
  const area = sandbox.dom.resultArea;
  const textEl = sandbox.dom.resultText;

  const req = await start(sandbox, port, 'hello');
  port.emit({ type: 'delta', requestId: req.requestId, delta: '半' });
  await sleep(80);
  port.emit({ type: 'error', requestId: req.requestId, error: '网络中断，请重试' });
  await sleep(20);

  assert.strictEqual(sandbox.dom.error.hidden, false, '错误必须显示在既有错误区');
  assert.strictEqual(sandbox.dom.error.textContent, '网络中断，请重试');
  assert.strictEqual(area.hidden, false, '已显示的局部译文不得清屏');
  assert.strictEqual(textEl.textContent, '半');
  assert.strictEqual(area.classList.contains('sp-result-streaming'), false, '出错时恢复自然高度');
  assert.strictEqual(textEl.getAttribute('aria-busy'), null);
  assert.strictEqual(sandbox.dom.loading.hidden, true);
});

test('首个增量之前失败：保持既有行为（隐藏结果区）', async () => {
  const { sandbox, port } = loadSidePanel();
  const req = await start(sandbox, port, 'hello');
  port.emit({ type: 'error', requestId: req.requestId, error: '翻译失败' });
  await sleep(20);
  assert.strictEqual(sandbox.dom.error.hidden, false);
  assert.strictEqual(sandbox.dom.resultArea.hidden, true);
});

// ==================== 降级与作废 ====================

test('长连接不可用：降级到一次性消息通道，结果照常落地', async () => {
  const { sandbox, chrome, port } = loadSidePanel();
  chrome.__connectThrows = true;
  chrome.__reply = { success: true, translation: '一次性结果', mode: 'remote' };

  sandbox.runTranslation('hello');
  await sleep(30);

  assert.strictEqual(port.posted.length, 0, '建连失败时不得发出长连接请求');
  assert.strictEqual(chrome.__sent.length, 1, '必须降级到一次消息通道重发一次');
  assert.strictEqual(chrome.__sent[0].action, 'translate');
  assert.strictEqual(chrome.__sent[0].text, 'hello');
  assert.strictEqual(sandbox.dom.resultText.textContent, '一次性结果');
});

test('已渲染增量后传输层断开：绝不降级重发，保留半截并提示错误', async () => {
  const { sandbox, chrome, port } = loadSidePanel();
  chrome.__reply = { success: true, translation: '一次性结果', mode: 'remote' };
  const req = await start(sandbox, port, 'hello');
  port.emit({ type: 'delta', requestId: req.requestId, delta: '半' });
  await sleep(80);
  assert.strictEqual(sandbox.dom.resultText.textContent, '半');

  // 传输层断开：客户端以 transport 错误结算在途请求
  port._disconnect();
  await sleep(30);

  assert.strictEqual(chrome.__sent.length, 0,
    '已经出现过增量还重发，会在结果区出现重复文本并白烧配额');
  assert.strictEqual(sandbox.dom.error.hidden, false, '必须提示错误');
  assert.strictEqual(sandbox.dom.resultText.textContent, '半', '已渲染的半截必须留在原处');
  assert.strictEqual(sandbox.dom.resultArea.hidden, false, '半截可见时结果区不得隐藏');
});

test('错误携带 partial：即使增量还没写进结果区也保留半截', async () => {
  const { sandbox, chrome, port } = loadSidePanel();
  const req = await start(sandbox, port, 'hello');
  // 增量还在 50ms 合并窗口里，错误先到：服务端带回的半截是当前最完整的内容
  port.emit({ type: 'error', requestId: req.requestId, error: '网络中断，请重试', partial: '半截译文' });
  await sleep(20);

  assert.strictEqual(sandbox.dom.error.hidden, false);
  assert.strictEqual(sandbox.dom.resultArea.hidden, false, '有 partial 时不得清屏');
  assert.strictEqual(sandbox.dom.resultText.textContent, '半截译文',
    'error.partial 必须透传进半截保留逻辑');
  assert.strictEqual(chrome.__sent.length, 0, '后台返回的翻译错误不得降级重发');
});

test('关闭「流式输出」：侧边栏不得建长连接请求，直接走一次性通道', async () => {
  const { sandbox, chrome, port } = loadSidePanel({ config: { streamOutput: false } });
  await sleep(0); // 等配置读取落地
  chrome.__reply = { success: true, translation: '一次性结果', mode: 'remote' };

  sandbox.runTranslation('hello');
  await sleep(30);

  assert.strictEqual(port.posted.length, 0, '关闭流式输出后不得再走长连接');
  assert.strictEqual(chrome.__sent.length, 1, '必须走一次性消息通道');
  assert.strictEqual(chrome.__sent[0].action, 'translate');
  assert.strictEqual(sandbox.dom.resultText.textContent, '一次性结果');
});

test('清除会作废在途流式请求：迟到的增量不得写回已清空的结果区', async () => {
  const { sandbox, port } = loadSidePanel();
  const req = await start(sandbox, port, 'hello');
  port.emit({ type: 'delta', requestId: req.requestId, delta: '你' });
  await sleep(80);
  assert.strictEqual(sandbox.dom.resultText.textContent, '你');

  sandbox.doClear();
  // 不只是本地丢弃：必须用 #75 的 cancel 协议通知后台真正停掉在途 fetch
  const cancelMsg = port.posted.filter((m) => m.type === 'cancel').pop();
  assert.ok(cancelMsg, '清除必须通过长连接通知后台中止在途请求');
  assert.strictEqual(cancelMsg.requestId, req.requestId, '取消消息必须指向在途请求');
  port.emit({ type: 'delta', requestId: req.requestId, delta: '好' });
  await sleep(80);
  port.emit({ type: 'done', requestId: req.requestId, translation: '你好', mode: 'remote' });
  await sleep(20);

  assert.strictEqual(sandbox.dom.resultText.textContent, '', '迟到增量/完成不得写进已清空的结果区');
  assert.strictEqual(sandbox._resultText, '');
  assert.strictEqual(sandbox.dom.resultArea.classList.contains('sp-result-streaming'), false);
});

// ==================== 源码级契约（HTML/CSS 接线） ====================

test('sidepanel.html：共享模块先加载，结果区是礼貌 live region', () => {
  const html = read('sidepanel.html');
  const order = ['config.js', 'request-generation.js', 'delta-buffer.js', 'stream-channel.js', 'sidepanel.js'];
  const indexes = order.map((f) => html.indexOf(`src="${f}"`));
  indexes.forEach((idx, i) => assert.ok(idx >= 0, `sidepanel.html 缺少 ${order[i]}`));
  for (let i = 1; i < indexes.length; i++) {
    assert.ok(indexes[i] > indexes[i - 1], `sidepanel.html 脚本顺序错误：${order[i]} 必须在 ${order[i - 1]} 之后`);
  }
  assert.match(html, /id="resultText"[^>]*aria-live="polite"/, '结果区必须是 polite live region');
  assert.match(html, /id="resultText"[^>]*aria-atomic="true"/, '结果区必须整段播报（aria-atomic）');
});

test('sidepanel.css：流式限高由 sp-result-streaming 驱动，完成后自然高度（扩展页不用 !important）', () => {
  const css = read('sidepanel.css');
  const start = css.indexOf('.sp-result-area.sp-result-streaming');
  assert.ok(start >= 0, '缺少流式限高规则');
  const rule = css.slice(start, css.indexOf('}', start));
  assert.match(rule, /max-height/, '流式期间结果区必须限高');
  assert.match(rule, /display:\s*flex/, '结果区必须能向内收缩');
  assert.doesNotMatch(rule, /!important/, '扩展页样式不使用 !important');
  assert.match(css, /\.sp-result-area\.sp-result-streaming \.sp-result-text\s*\{[^}]*overflow-y:\s*auto/,
    '流式期间结果区必须内部滚动');
});

test('sidepanel.js 不接预翻译：侧边栏不走缓存，不得出现任何预取逻辑', () => {
  const js = read('sidepanel.js');
  assert.doesNotMatch(js, /prefetch|Prefetch|预取|预翻译/i, '侧边栏不得接预翻译（它不走缓存）');
});
