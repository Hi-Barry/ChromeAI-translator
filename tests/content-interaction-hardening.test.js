/**
 * 内容脚本交互加固（ticket #87）
 *
 * 三个交互回归，全部用 node DOM 桩直接加载真实脚本、从公共入口驱动：
 *   1. image-translate.js：进入图片选区模式快照 body 内联 user-select，退出逐字恢复
 *      （空 / text / 自定义值，重复进入退出、异常退出都不得抹掉宿主原值）；
 *   2. content.js：加载看门狗超时除展示超时错误外还要复位图片翻译进行中状态，
 *      否则用户点空白关不掉弹窗、无法重试；成功/失败路径仍正常复位；
 *   3. content.js：复制按钮在 navigator.clipboard 缺失或同步抛错时落到
 *      execCommand('copy') 兜底，不抛同步异常、不产生未捕获拒绝；有 API 时行为不变。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// ==================== 轻量 DOM / 计时器桩 ====================

function createStyle() {
  const props = new Map();
  const style = {
    setProperty(name, value, priority) {
      const key = String(name);
      const val = value == null ? '' : String(value);
      if (val === '') {
        props.delete(key);
        return;
      }
      props.set(key, { value: val, priority: priority ? String(priority) : '' });
    },
    getPropertyValue(name) {
      const entry = props.get(String(name));
      return entry ? entry.value : '';
    },
    getPropertyPriority(name) {
      const entry = props.get(String(name));
      return entry ? entry.priority : '';
    },
    removeProperty(name) {
      const key = String(name);
      const old = props.has(key) ? props.get(key).value : '';
      props.delete(key);
      return old;
    },
  };
  for (const [cssName, jsName] of [
    ['user-select', 'userSelect'],
    ['z-index', 'zIndex'],
    ['font-size', 'fontSize'],
  ]) {
    Object.defineProperty(style, jsName, {
      get() { return style.getPropertyValue(cssName); },
      set(v) { style.setProperty(cssName, v); },
      configurable: true,
    });
  }
  return style;
}

function parseOpeningTag(html, match) {
  const attrText = match[2] || '';
  const idMatch = /\bid="([^"]*)"/.exec(attrText);
  const classMatch = /\bclass="([^"]*)"/.exec(attrText);
  const tag = match[1];
  const startInner = match.index + match[0].length;
  const closeIdx = html.indexOf('</' + tag + '>', startInner);
  return {
    tagName: tag,
    id: idMatch ? idMatch[1] : '',
    className: classMatch ? classMatch[1] : '',
    inner: closeIdx >= 0 ? html.slice(startInner, closeIdx) : '',
  };
}

function findTagInHtml(html, selector) {
  if (!html || typeof selector !== 'string' || !selector) return null;
  let mode = 'tag';
  let wanted = selector.toLowerCase();
  if (selector[0] === '#') {
    mode = 'id';
    wanted = selector.slice(1);
  } else if (selector[0] === '.') {
    mode = 'class';
    wanted = selector.slice(1);
  }
  const re = /<([a-zA-Z][\w-]*)([^>]*)>/g;
  let match;
  while ((match = re.exec(html))) {
    const tag = match[1];
    const attrText = match[2] || '';
    if (mode === 'tag') {
      if (tag.toLowerCase() === wanted) return parseOpeningTag(html, match);
      continue;
    }
    if (mode === 'id') {
      const idMatch = /\bid="([^"]*)"/.exec(attrText);
      if (idMatch && idMatch[1] === wanted) return parseOpeningTag(html, match);
      continue;
    }
    const classMatch = /\bclass="([^"]*)"/.exec(attrText);
    if (classMatch && classMatch[1].split(/\s+/).includes(wanted)) {
      return parseOpeningTag(html, match);
    }
  }
  return null;
}

function createElement(tagName, env) {
  const listeners = Object.create(null);
  const attrs = Object.create(null);
  const classes = new Set();
  const childCache = new Map();
  let innerHTML = '';
  let className = '';

  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    style: createStyle(),
    id: '',
    hidden: false,
    title: '',
    textContent: '',
    value: '',
    dataset: {},
    children: [],
    parentNode: null,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    offsetWidth: 200,
    offsetHeight: 100,
    naturalWidth: 0,
    naturalHeight: 0,
    classList: {
      add(...names) { names.forEach((n) => classes.add(String(n))); },
      remove(...names) { names.forEach((n) => classes.delete(String(n))); },
      contains(name) { return classes.has(String(name)); },
      toggle(name, force) {
        const key = String(name);
        const shouldAdd = force === undefined ? !classes.has(key) : !!force;
        if (shouldAdd) classes.add(key); else classes.delete(key);
        return shouldAdd;
      },
    },
    setAttribute(name, value) {
      const key = String(name);
      attrs[key] = String(value);
      if (key === 'id') el.id = String(value);
      if (key === 'class') el.className = String(value);
    },
    getAttribute(name) {
      const key = String(name);
      if (key === 'id' && el.id) return el.id;
      if (key === 'class' && el.className) return el.className;
      return key in attrs ? attrs[key] : null;
    },
    removeAttribute(name) { delete attrs[String(name)]; },
    hasAttribute(name) { return String(name) in attrs; },
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = el;
      el.children.push(child);
      if (env && env.onAppend) env.onAppend(child);
      return child;
    },
    remove() {
      if (el.parentNode) {
        const i = el.parentNode.children.indexOf(el);
        if (i >= 0) el.parentNode.children.splice(i, 1);
        el.parentNode = null;
      }
      if (env && env.onRemove) env.onRemove(el);
    },
    contains(node) {
      if (node === el) return true;
      return el.children.some((child) => child.contains && child.contains(node));
    },
    addEventListener(type, fn) {
      (listeners[type] || (listeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    emit(type, event) {
      const arr = listeners[type] ? [...listeners[type]] : [];
      arr.forEach((fn) => fn(event));
    },
    listenerCount(type) { return listeners[type] ? listeners[type].length : 0; },
    querySelector(selector) {
      if (typeof selector !== 'string') return null;
      if (childCache.has(selector)) return childCache.get(selector);
      const found = findTagInHtml(innerHTML, selector);
      if (!found) return null;
      const child = createElement(found.tagName, env);
      if (found.id) child.id = found.id;
      if (found.className) child.className = found.className;
      child.innerHTML = found.inner;
      childCache.set(selector, child);
      return child;
    },
    querySelectorAll() { return []; },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100 };
    },
    focus() {},
    blur() {},
  };

  Object.defineProperty(el, 'className', {
    get() { return className; },
    set(value) {
      className = String(value);
      classes.clear();
      className.split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    configurable: true,
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return innerHTML; },
    set(value) {
      innerHTML = String(value);
      childCache.clear();
    },
    configurable: true,
  });
  return el;
}

function createDocumentEnv() {
  const byId = new Map();
  const documentListeners = Object.create(null);
  const env = {
    byId,
    documentListeners,
    execCommands: [],
    selectedRangeNode: null,
  };
  const registerTree = (node) => {
    if (node.id) byId.set(node.id, node);
    (node.children || []).forEach(registerTree);
  };
  const unregisterTree = (node) => {
    if (node.id && byId.get(node.id) === node) byId.delete(node.id);
    (node.children || []).forEach(unregisterTree);
  };
  env.onAppend = registerTree;
  env.onRemove = unregisterTree;

  const root = createElement('html', env);
  const body = createElement('body', env);
  const document = {
    readyState: 'complete',
    documentElement: root,
    body,
    activeElement: body,
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return createElement(tag, env); },
    createRange() {
      return { selectNodeContents(node) { env.selectedRangeNode = node; } };
    },
    execCommand(command) {
      env.execCommands.push(command);
      return true;
    },
    addEventListener(type, fn) {
      (documentListeners[type] || (documentListeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = documentListeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatch(type, event) {
      const arr = documentListeners[type] ? [...documentListeners[type]] : [];
      arr.forEach((fn) => fn(event));
    },
    listenerCount(type) {
      return documentListeners[type] ? documentListeners[type].length : 0;
    },
    contains() { return true; },
    querySelectorAll() { return []; },
  };
  env.document = document;
  env.body = body;
  env.root = root;
  return env;
}

function createFakeTimers() {
  let seq = 1;
  const timers = new Map();
  const add = (type, fn, ms) => {
    const id = seq++;
    timers.set(id, { id, type, fn, ms: Number(ms) || 0 });
    return id;
  };
  return {
    timers,
    setTimeout(fn, ms) { return add('timeout', fn, ms); },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { return add('interval', fn, ms); },
    clearInterval(id) { timers.delete(id); },
    countByDelay(ms) {
      return [...timers.values()].filter((t) => t.ms === ms).length;
    },
    fireNextByDelay(ms) {
      const found = [...timers.values()]
        .filter((t) => t.type === 'timeout' && t.ms === ms)
        .sort((a, b) => a.id - b.id)[0];
      if (!found) throw new Error(`没有延迟 ${ms}ms 的定时器`);
      timers.delete(found.id);
      found.fn();
    },
  };
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

// ==================== image-translate.js 选区模式 ====================

function loadImageTranslate(options = {}) {
  const dom = createDocumentEnv();
  const windowListeners = Object.create(null);
  const timers = createFakeTimers();
  const chromeListeners = [];
  const sandbox = {
    document: dom.document,
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    Toast: { setTheme() {}, show() {} },
    MessageUtils: { handleTabMessage(request, sender, sendResponse, handler) { handler(sendResponse); return true; } },
    debugLog() {},
    chrome: {
      runtime: {
        onMessage: { addListener(fn) { chromeListeners.push(fn); } },
      },
      storage: {
        onChanged: { addListener() {} },
      },
    },
    addEventListener(type, fn) {
      (windowListeners[type] || (windowListeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = windowListeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatch(type, event) {
      (windowListeners[type] ? [...windowListeners[type]] : []).forEach((fn) => fn(event));
    },
  };
  sandbox.window = sandbox;
  sandbox.navigator = { clipboard: { writeText: () => Promise.resolve() } };
  sandbox.Blob = class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } };
  sandbox.ClipboardItem = class FakeClipboardItem {
    constructor(items) { this.items = items; }
  };
  vm.createContext(sandbox);
  vm.runInContext(read('image-translate.js'), sandbox, { filename: 'image-translate.js' });
  return { sandbox, dom, timers, windowListeners };
}

function enterImagePicker(sandbox) {
  sandbox.dispatch('ai-translator:trigger-image-picker', {});
}

function escapeImagePicker(dom) {
  dom.document.dispatch('keydown', {
    key: 'Escape',
    preventDefault() {},
  });
}

test('图片选区：body 原内联 user-select 为空时退出恢复为空', () => {
  const { sandbox, dom } = loadImageTranslate();
  assert.strictEqual(dom.body.style.getPropertyValue('user-select'), '', '前置：body 未设置 user-select');

  enterImagePicker(sandbox);
  assert.strictEqual(dom.body.style.getPropertyValue('user-select'), 'none', '进入选区模式应禁用文本选择');
  assert.strictEqual(dom.root.children.length, 2, '应挂载遮罩与选区框到 documentElement');

  escapeImagePicker(dom);
  assert.strictEqual(dom.body.style.getPropertyValue('user-select'), '', '退出后应恢复原有空值');
  assert.strictEqual(dom.body.style.userSelect, '', '退出后不应残留 user-select');
  assert.strictEqual(dom.root.children.length, 0, '遮罩与选区框必须移除');
  assert.strictEqual(dom.document.listenerCount('mousedown'), 0, '事件监听必须清理');
  assert.strictEqual(dom.document.listenerCount('keydown'), 0, '事件监听必须清理');
});

test('图片选区：body 原内联 user-select 为 text 时退出逐字恢复', () => {
  const { sandbox, dom } = loadImageTranslate();
  dom.body.style.setProperty('user-select', 'text');

  enterImagePicker(sandbox);
  assert.strictEqual(dom.body.style.getPropertyValue('user-select'), 'none');

  escapeImagePicker(dom);
  assert.strictEqual(dom.body.style.getPropertyValue('user-select'), 'text',
    '退出必须恢复宿主页面原有的内联 user-select，而不是无条件清空');
  assert.strictEqual(dom.body.style.userSelect, 'text');
});

test('图片选区：body 原内联 user-select 为自定义值且带优先级时退出逐字恢复', () => {
  const { sandbox, dom } = loadImageTranslate();
  dom.body.style.setProperty('user-select', 'all', 'important');

  enterImagePicker(sandbox);
  assert.strictEqual(dom.body.style.getPropertyValue('user-select'), 'none');

  escapeImagePicker(dom);
  assert.strictEqual(dom.body.style.getPropertyValue('user-select'), 'all');
  assert.strictEqual(dom.body.style.getPropertyPriority('user-select'), 'important',
    '原内联值的优先级也应恢复');
});

test('图片选区：重复进入/退出与活跃期间再次进入都不污染原值', () => {
  const { sandbox, dom } = loadImageTranslate();
  dom.body.style.userSelect = 'text';

  enterImagePicker(sandbox);
  // 活跃期间重复触发进入：不得覆盖已保存快照，也不得重复挂载遮罩
  enterImagePicker(sandbox);
  assert.strictEqual(dom.root.children.length, 2, '重复进入不应叠加遮罩/选区框');
  assert.strictEqual(dom.body.style.userSelect, 'none');

  escapeImagePicker(dom);
  escapeImagePicker(dom); // 重复退出：幂等
  assert.strictEqual(dom.body.style.userSelect, 'text');
  assert.strictEqual(dom.root.children.length, 0);

  enterImagePicker(sandbox);
  assert.strictEqual(dom.body.style.userSelect, 'none');
  escapeImagePicker(dom);
  assert.strictEqual(dom.body.style.userSelect, 'text', '重复进入/退出后仍应逐字恢复原值');
});

// ==================== content.js VM 加载 ====================

const CONTENT_SHARED_SCRIPTS = [
  'config.js',
  'text-split.js',
  'translation-cache.js',
  'cache-context.js',
  'request-generation.js',
  'message-utils.js',
  'stream-channel.js',
  'delta-buffer.js',
  'prefetch-policy.js',
  'code-fragments.js',
  'toast.js',
];

async function loadContent(options = {}) {
  const dom = createDocumentEnv();
  const timers = createFakeTimers();
  const windowListeners = Object.create(null);
  const chromeSentMessages = [];
  const selection = {
    ranges: [],
    toString() { return options.selectionText || ''; },
    removeAllRanges() { selection.ranges = []; },
    addRange(range) { selection.ranges.push(range); },
  };
  const chrome = {
    runtime: {
      lastError: null,
      onMessage: { addListener() {} },
      connect() {
        const port = {
          onMessage: { addListener() {} },
          onDisconnect: { addListener() {} },
          postMessage() {},
          disconnect() {},
        };
        return port;
      },
      sendMessage(message) {
        chromeSentMessages.push(message);
        return Promise.resolve({ success: true, translation: 'ok', mode: 'remote' });
      },
    },
    storage: {
      sync: {
        get(defaults) {
          if (typeof defaults === 'string') return Promise.resolve({});
          return Promise.resolve(Object.assign({}, defaults || {}, options.config || {}));
        },
        set() { return Promise.resolve(); },
        onChanged: { addListener() {} },
      },
      local: {
        get(defaults) {
          if (typeof defaults === 'string') return Promise.resolve({});
          return Promise.resolve(Object.assign({}, defaults || {}));
        },
        set() { return Promise.resolve(); },
        onChanged: { addListener() {} },
      },
      onChanged: { addListener() {} },
    },
    tabs: {
      getCurrent(callback) { callback(null); },
    },
  };

  const sandbox = {
    document: dom.document,
    chrome,
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    requestAnimationFrame(fn) { return timers.setTimeout(fn, 16); },
    cancelAnimationFrame(id) { timers.clearTimeout(id); },
    getSelection() { return selection; },
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener(type, fn) {
      (windowListeners[type] || (windowListeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = windowListeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatch(type, event) {
      (windowListeners[type] ? [...windowListeners[type]] : []).forEach((fn) => fn(event));
    },
    Blob: class FakeBlob {
      constructor(parts, opts) {
        this.parts = parts;
        this.type = opts && opts.type;
      }
    },
  };
  if ('navigator' in options) {
    sandbox.navigator = options.navigator;
  } else {
    sandbox.navigator = { clipboard: { writeText: () => Promise.resolve() } };
  }
  if (options.ClipboardItem) sandbox.ClipboardItem = options.ClipboardItem;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const file of CONTENT_SHARED_SCRIPTS) {
    vm.runInContext(read(file), sandbox, { filename: file });
  }
  vm.runInContext(read('content.js'), sandbox, { filename: 'content.js' });
  await flushMicrotasks();
  return { sandbox, dom, timers, chrome, selection, chromeSentMessages };
}

function clickOutside(dom) {
  dom.document.dispatch('click', { target: {} });
}

// ==================== content.js 看门狗 ====================

test('看门狗超时：展示超时错误并复位图片翻译进行中状态，用户可点空白关闭弹窗', async () => {
  const { sandbox, dom, timers } = await loadContent();

  sandbox.__aiTranslatorShowImageLoading();
  assert.ok(dom.document.getElementById('ai-translator-popup'), '加载弹窗应存在');
  assert.strictEqual(timers.countByDelay(130000), 1, '应启动一个看门狗定时器');

  // 进行中点击空白：不得关闭弹窗
  clickOutside(dom);
  assert.ok(dom.document.getElementById('ai-translator-popup'),
    '图片翻译进行中点击空白不得关闭弹窗');

  timers.fireNextByDelay(130000);
  const popup = dom.document.getElementById('ai-translator-popup');
  assert.ok(popup, '超时后弹窗仍在以展示错误');
  const textEl = popup.querySelector('.translated-text');
  assert.match(textEl.innerHTML, /翻译超时/, '超时必须展示超时错误');

  clickOutside(dom);
  assert.strictEqual(dom.document.getElementById('ai-translator-popup'), null,
    '看门狗超时后必须复位 isImageTranslating，点击空白应能关闭弹窗');

  // 关闭后可以重新发起图片翻译
  sandbox.__aiTranslatorShowImageLoading();
  assert.ok(dom.document.getElementById('ai-translator-popup'), '超时关闭后应能重新发起图片翻译');
  clickOutside(dom);
  assert.ok(dom.document.getElementById('ai-translator-popup'), '重新发起后仍处于进行中保护');
});

test('图片翻译成功与失败路径仍正常复位进行中状态', async () => {
  {
    const { sandbox, dom } = await loadContent();
    sandbox.__aiTranslatorShowImageLoading();
    sandbox.__aiTranslatorShowImagePopup('译文', 'remote');
    clickOutside(dom);
    assert.strictEqual(dom.document.getElementById('ai-translator-popup'), null,
      '成功回调后应允许关闭弹窗');
  }
  {
    const { sandbox, dom } = await loadContent();
    sandbox.__aiTranslatorShowImageLoading();
    sandbox.__aiTranslatorShowImageError('接口失败');
    clickOutside(dom);
    assert.strictEqual(dom.document.getElementById('ai-translator-popup'), null,
      '失败回调后应允许关闭弹窗');
  }
});

// ==================== content.js 复制兜底 ====================

async function clickCopyButton(env) {
  const { sandbox, dom } = env;
  sandbox.__aiTranslatorShowImageLoading();
  const popup = dom.document.getElementById('ai-translator-popup');
  assert.ok(popup && popup.querySelector('#translator-copy-btn'), '弹窗应包含复制按钮');
  const textEl = popup.querySelector('.translated-text');
  textEl.textContent = '你好，世界';
  const copyBtn = popup.querySelector('#translator-copy-btn');
  let error = null;
  try {
    copyBtn.emit('click', { stopPropagation() {} });
  } catch (e) {
    error = e;
  }
  return { sandbox, dom, popup, textEl, copyBtn, error };
}

test('复制：有 Clipboard API 时调用 writeText 并显示已复制反馈（行为不变）', async () => {
  const writes = [];
  const env = await loadContent({
    navigator: {
      clipboard: {
        writeText(text) {
          writes.push(text);
          return Promise.resolve();
        },
      },
    },
  });
  const { copyBtn, error } = await clickCopyButton(env);
  await flushMicrotasks();

  assert.strictEqual(error, null, '复制点击不应抛错');
  assert.deepStrictEqual(writes, ['你好，世界']);
  assert.strictEqual(copyBtn.title, '已复制', '复制成功应保留已复制反馈');
  assert.deepStrictEqual(env.dom.execCommands, [], 'Clipboard API 成功时不应走 execCommand');
});

test('复制：navigator.clipboard 缺失时不抛错并落到 execCommand copy 兜底', async () => {
  const env = await loadContent({ navigator: {} });
  const { copyBtn, error, textEl } = await clickCopyButton(env);

  assert.strictEqual(error, null, 'clipboard 缺失时点击处理器不得抛同步异常');
  assert.deepStrictEqual(env.dom.execCommands, ['copy'], '必须落到 document.execCommand("copy") 兜底');
  assert.strictEqual(env.dom.selectedRangeNode, textEl, '兜底复制前应选中译文节点');
  assert.strictEqual(copyBtn.title, '已复制', '兜底成功后仍应有已复制反馈');
});

test('复制：writeText 同步抛错时不产生未捕获异常并落到 execCommand copy 兜底', async () => {
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.once('unhandledRejection', onUnhandled);
  try {
    const env = await loadContent({
      navigator: {
        clipboard: {
          writeText() {
            throw new Error('Clipboard API blocked in insecure context');
          },
        },
      },
    });
    const { copyBtn, error, textEl } = await clickCopyButton(env);
    await flushMicrotasks();

    assert.strictEqual(error, null, 'writeText 同步抛错时点击处理器不得抛出');
    assert.deepStrictEqual(env.dom.execCommands, ['copy'], '同步抛错必须落到 execCommand("copy")');
    assert.strictEqual(env.dom.selectedRangeNode, textEl);
    assert.strictEqual(copyBtn.title, '已复制');
    assert.strictEqual(unhandled, null, '不得产生未捕获 Promise 拒绝');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('复制：writeText 异步拒绝且 ClipboardItem 不可用时落到 execCommand copy 兜底', async () => {
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.once('unhandledRejection', onUnhandled);
  try {
    const env = await loadContent({
      navigator: {
        clipboard: {
          writeText() { return Promise.reject(new Error('denied')); },
        },
      },
    });
    const { copyBtn, error } = await clickCopyButton(env);
    await flushMicrotasks();

    assert.strictEqual(error, null);
    assert.deepStrictEqual(env.dom.execCommands, ['copy'],
      'writeText 拒绝且无 ClipboardItem 时应直接走 execCommand 兜底');
    assert.strictEqual(copyBtn.title, '已复制');
    assert.strictEqual(unhandled, null, '不得产生未捕获 Promise 拒绝');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});
