/**
 * 区块选区（Picker）在 page-translate.js 中的编排行为（#99）
 *
 * page-translate.js 是经典脚本 IIFE，node 里不能 require；沿用仓内既有做法：
 * 按名字截出真实顶层函数、注入依赖后直接执行，断言外部可观察行为（不扫描源码字面量）。
 * 引擎自身的语义块识别/命中/升降级契约由 tests/picker-engine.test.js 覆盖。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function extractFunction(name) {
  const src = read('page-translate.js');
  const marker = 'function ' + name + '(';
  let start = src.indexOf(marker);
  assert.notStrictEqual(start, -1, `page-translate.js 缺少顶层函数 ${name}()`);
  if (src.slice(start - 6, start) === 'async ') start -= 6;
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`函数 ${name}() 花括号不配平`);
}

function compile(name, deps) {
  const names = Object.keys(deps);
  return new Function(...names, 'return ' + extractFunction(name))(...names.map((n) => deps[n]));
}

function mouseEvent(extra = {}) {
  return Object.assign({
    target: null,
    clientX: 12,
    clientY: 34,
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; }
  }, extra);
}

// ==================== 选区翻译分支 ====================

test('translatePickedSelection：原子块只翻该块；分组容器批量翻译全部 blocks 并提示数量', async () => {
  const singleCalls = [];
  const batchCalls = [];
  const toasts = [];
  const translate = compile('translatePickedSelection', {
    translateSingleBlock: async (el) => { singleCalls.push(el); },
    translateBlocks: async (blocks) => { batchCalls.push(blocks); return 0; },
    Toast: { show: (message, type) => toasts.push([message, type]) }
  });

  assert.deepStrictEqual(await translate({ kind: 'block', anchorBlock: 'b1', blocks: ['b1'] }),
    { translated: 1 });
  assert.deepStrictEqual(singleCalls, ['b1']);
  assert.deepStrictEqual(batchCalls, []);
  assert.deepStrictEqual(toasts, []);

  assert.deepStrictEqual(
    await translate({ kind: 'container', anchorBlock: 'b1', blocks: ['b1', 'b2', 'b3'] }),
    { translated: 3 });
  assert.deepStrictEqual(batchCalls, [['b1', 'b2', 'b3']],
    '容器选区必须复用 translateBlocks 批量通道');
  assert.deepStrictEqual(toasts, [['正在翻译 3 个文本块...', 'info']]);
  assert.deepStrictEqual(await translate(null), { translated: 0 });
});

// ==================== 主动升降级（[ / ]、方向键、Alt+滚轮） ====================

test('changePickerLevel：升/降级更新选区并重定位覆盖层；到边界返回 false；过期选区清空', () => {
  const positioned = [];
  let hidden = 0;
  const current = { kind: 'block', level: 0, rect: { left: 0, top: 0, width: 10, height: 10 } };
  const next = { kind: 'container', level: 1, rect: { left: 1, top: 2, width: 30, height: 40 } };
  const seen = [];
  const change = compile('changePickerLevel', {
    currentPick: current,
    pickerEngine: {
      expandSelection: (sel, delta) => { seen.push([sel, delta]); return next; }
    },
    positionOverlay: (rect, kind) => positioned.push([rect, kind]),
    hideOverlay: () => { hidden++; }
  });
  assert.strictEqual(change(1), true);
  assert.deepStrictEqual(seen, [[current, 1]]);
  assert.deepStrictEqual(positioned, [[next.rect, 'container']]);

  const atEdge = compile('changePickerLevel', {
    currentPick: current,
    pickerEngine: { expandSelection: () => current },
    positionOverlay: () => { positioned.push('should-not'); },
    hideOverlay: () => { hidden++; }
  });
  assert.strictEqual(atEdge(1), false, '到顶/到底未改变级别时不吞键');
  assert.strictEqual(positioned.length, 1);

  const stale = compile('changePickerLevel', {
    currentPick: current,
    pickerEngine: { expandSelection: () => null },
    positionOverlay: () => { positioned.push('should-not'); },
    hideOverlay: () => { hidden++; }
  });
  assert.strictEqual(stale(1), true);
  assert.strictEqual(hidden, 1, '过期选区必须隐藏覆盖层');

  const none = compile('changePickerLevel', {
    currentPick: null,
    pickerEngine: { expandSelection: () => { throw new Error('不应调用'); } },
    positionOverlay() {},
    hideOverlay() {}
  });
  assert.strictEqual(none(1), false);
});

test('onPickerKeyDown：Esc 退出；]/ArrowDown 放大、[/ArrowUp 缩小；边界/修饰键/PDF 放行', () => {
  const keyEvent = (key, extra = {}) => Object.assign({
    key,
    prevented: false,
    stopped: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; }
  }, extra);
  const run = (deps, event) => {
    const fn = compile('onPickerKeyDown', Object.assign({
      pickerActive: true,
      isPdfViewerPage: () => false,
      currentPick: { kind: 'block', level: 0 },
      pickerEngine: {},
      changePickerLevel: () => true,
      exitPickerMode: () => {},
      ...deps
    }));
    fn(event);
    return event;
  };

  let exited = 0;
  let ev = run({ exitPickerMode: () => { exited++; } }, keyEvent('Escape'));
  assert.strictEqual(exited, 1);
  assert.strictEqual(ev.prevented, true);

  for (const [key, expected] of [[']', 1], ['ArrowDown', 1], ['[', -1], ['ArrowUp', -1]]) {
    const deltas = [];
    ev = run({ changePickerLevel: (d) => { deltas.push(d); return true; } }, keyEvent(key));
    assert.deepStrictEqual(deltas, [expected], `${key} 的升降级方向`);
    assert.strictEqual(ev.prevented, true, `${key} 实际改变级别时必须吞键`);
  }

  ev = run({ changePickerLevel: () => false }, keyEvent(']'));
  assert.strictEqual(ev.prevented, false, '到达边界未改变级别时不得吞键');

  for (const deps of [
    { currentPick: null },
    { isPdfViewerPage: () => true },
    { pickerActive: false }
  ]) {
    let called = 0;
    ev = run(Object.assign({ changePickerLevel: () => { called++; return true; } }, deps), keyEvent(']'));
    assert.strictEqual(called, 0);
    assert.strictEqual(ev.prevented, false);
  }

  let modified = 0;
  ev = run({ changePickerLevel: () => { modified++; return true; } }, keyEvent(']', { ctrlKey: true }));
  assert.strictEqual(modified, 0, '带修饰键不改变选区');
});

test('onPickerWheel：Alt+滚轮向上放大、向下缩小并拦截滚动；无选区/无 Alt/PDF 不干预', () => {
  const wheel = (deps, extra) => {
    const deltas = [];
    const fn = compile('onPickerWheel', Object.assign({
      pickerActive: true,
      isPdfViewerPage: () => false,
      pickerEngine: {},
      currentPick: { kind: 'block', level: 0 },
      changePickerLevel: (d) => { deltas.push(d); return true; }
    }, deps));
    const ev = Object.assign({
      altKey: true,
      deltaY: -120,
      prevented: false,
      stopped: false,
      preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; }
    }, extra);
    fn(ev);
    return { ev, deltas };
  };

  let out = wheel({}, {});
  assert.deepStrictEqual(out.deltas, [1]);
  assert.strictEqual(out.ev.prevented, true);

  out = wheel({}, { deltaY: 120 });
  assert.deepStrictEqual(out.deltas, [-1]);
  assert.strictEqual(out.ev.prevented, true);

  out = wheel({}, { deltaY: 0 });
  assert.deepStrictEqual(out.deltas, []);
  assert.strictEqual(out.ev.prevented, false, 'deltaY=0 忽略，不拦截滚动');

  out = wheel({}, { altKey: false });
  assert.deepStrictEqual(out.deltas, []);
  assert.strictEqual(out.ev.prevented, false);

  out = wheel({ currentPick: null }, {});
  assert.deepStrictEqual(out.deltas, []);
  assert.strictEqual(out.ev.prevented, false);

  out = wheel({ isPdfViewerPage: () => true }, {});
  assert.deepStrictEqual(out.deltas, []);
  assert.strictEqual(out.ev.prevented, false);
});

// ==================== 点空白退出 / 禁区优先 ====================

test('onPickerMouseDown：先同步冲刷悬停命中；空白退出；命中块/PDF 段落不退出；FAB 区不参与', () => {
  const run = (deps, event) => {
    const calls = [];
    const fn = compile('onPickerMouseDown', Object.assign({
      pickerActive: true,
      currentPick: null,
      currentPdfPara: null,
      flushPendingPickerMove: (x, y) => calls.push(['flush', x, y]),
      exitPickerMode: () => calls.push(['exit'])
    }, deps));
    fn(event);
    return calls;
  };

  assert.deepStrictEqual(
    run({}, mouseEvent({ clientX: 50, clientY: 60 })),
    [['flush', 50, 60], ['exit']],
    '空白处 mousedown 必须同步冲刷命中后退出选区模式');

  assert.deepStrictEqual(
    run({ currentPick: { kind: 'block' } }, mouseEvent()),
    [['flush', 12, 34]],
    '命中原子块时不退出');
  assert.deepStrictEqual(
    run({ currentPdfPara: { para: {} } }, mouseEvent()),
    [['flush', 12, 34]],
    'PDF 段落只记在 currentPdfPara 上时不得被当成点空白退出');

  const fabTarget = { closest: (sel) => (String(sel).includes('.ai-translate-fab') ? {} : null) };
  assert.deepStrictEqual(
    run({}, mouseEvent({ target: fabTarget })),
    [],
    'FAB/菜单/toast 上的点击不算点空白');
  assert.deepStrictEqual(run({ pickerActive: false }, mouseEvent()), []);
});

// ==================== 进入 / 退出生命周期（PDF 不创建 HTML 引擎） ====================

function makeEnterHarness(isPdf) {
  const appended = [];
  const listeners = [];
  const observers = [];
  const engineCalls = [];
  const toasts = [];
  const prefetchCalls = [];
  const fakeDocument = {
    body: { style: { userSelect: 'text' } },
    createElement: () => ({
      style: {},
      attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; }
    }),
    documentElement: { appendChild: (el) => appended.push(el) },
    addEventListener: (type, fn, options) => listeners.push({ type, options })
  };
  const enter = compile('enterPickerMode', {
    pickerActive: false,
    currentPick: null,
    currentPdfPara: null,
    pickerLastPointer: null,
    pickerPendingMove: null,
    pickerRaf: null,
    pickerRefreshTimer: null,
    pickerMutationTimer: null,
    pickerMutationObserver: null,
    cancelAnimationFrame() {},
    clearTimeout() {},
    onPickerMove() {},
    onPickerClick() {},
    onPickerKeyDown() {},
    onPickerMouseDown() {},
    onPickerViewportChange() {},
    onPickerWheel() {},
    onPickerDomMutations() {},
    document: fakeDocument,
    window: { addEventListener: (type) => listeners.push({ type, options: 'window' }) },
    themeAttr() {},
    isPdfViewerPage: () => isPdf,
    PickerEngine: {
      createPickerEngine: () => {
        engineCalls.push('create');
        return { collectBlocks: (root) => { engineCalls.push(['collectBlocks', root]); return []; } };
      }
    },
    MutationObserver: function (cb) {
      const record = { cb, observed: null, disconnected: false };
      observers.push(record);
      this.observe = (target, options) => { record.observed = { target, options }; };
      this.disconnect = () => { record.disconnected = true; };
    },
    Toast: { show: (message, type) => toasts.push([message, type]) },
    LOG_PREFIX: '[test]',
    debugLog() {},
    startPickerPrefetch: () => prefetchCalls.push('prefetch')
  });
  enter();
  return { appended, listeners, observers, engineCalls, toasts, prefetchCalls, fakeDocument };
}

test('enterPickerMode：非 PDF 进入时创建引擎快照、监听 scroll/resize/DOM 变更、注册 capture 监听并更新提示文案', () => {
  const h = makeEnterHarness(false);
  assert.strictEqual(h.appended.length, 1, '覆盖层挂 documentElement');
  assert.strictEqual(h.appended[0].className, 'ai-picker-overlay');
  assert.deepStrictEqual(h.engineCalls.map((c) => (Array.isArray(c) ? c[0] : c)),
    ['create', 'collectBlocks'], '进入选区模式即建立一次快照索引');
  assert.strictEqual(h.engineCalls[1][1], h.fakeDocument.body);
  assert.strictEqual(h.fakeDocument.body.style.userSelect, 'none');

  const types = h.listeners.map((l) => l.type);
  ['mousemove', 'click', 'keydown', 'mousedown', 'scroll', 'resize', 'wheel'].forEach((type) => {
    assert.ok(types.includes(type), `缺少 ${type} 监听`);
  });
  const hover = h.listeners.find((l) => l.type === 'mousemove');
  assert.ok(hover.options && hover.options.capture === true, 'mousemove 必须捕获阶段监听');
  const wheel = h.listeners.find((l) => l.type === 'wheel');
  assert.ok(wheel.options && wheel.options.capture === true && wheel.options.passive === false,
    'wheel 必须 capture 且 passive:false 才能拦截 Alt+滚轮');

  assert.strictEqual(h.observers.length, 1, 'DOM 变更观察器只建一个');
  const observed = h.observers[0].observed;
  assert.strictEqual(observed.target, h.fakeDocument.body, '只观察 body，避开 documentElement 上的覆盖层');
  assert.strictEqual(observed.options.childList, true);
  assert.strictEqual(observed.options.characterData, true);
  assert.strictEqual(observed.options.subtree, true);
  assert.ok(observed.options.attributeFilter.includes('open'));
  assert.ok(observed.options.attributeFilter.includes('data-ai-translated'));
  assert.ok(observed.options.attributeFilter.includes('aria-labelledby'));
  assert.ok(observed.options.attributeFilter.includes('aria-describedby'));

  assert.strictEqual(h.toasts.length, 1);
  assert.ok(!h.toasts[0][0].includes('[ / ]'), '轻提示保持简单，不再要求用户记快捷键');
  assert.ok(h.toasts[0][0].includes('Esc') && h.toasts[0][0].includes('空白'), '轻提示文案必须告知点区域外空白或 Esc 退出');
  assert.deepStrictEqual(h.prefetchCalls, ['prefetch']);
});

test('enterPickerMode：PDF 不创建 HTML 引擎/观察器/wheel 监听（只走文本层段落模型）', () => {
  const h = makeEnterHarness(true);
  assert.deepStrictEqual(h.engineCalls, [], 'PDF 页不得创建 PickerEngine 实例');
  assert.strictEqual(h.observers.length, 0, 'PDF 页不得注册 HTML 的 MutationObserver');
  const types = h.listeners.map((l) => l.type);
  assert.ok(!types.includes('wheel'), 'PDF 页不得注册 Alt+滚轮升降级监听');
  assert.ok(types.includes('scroll') && types.includes('resize'), '仍监听滚动/缩放以重定位 PDF 段落高亮');
  assert.deepStrictEqual(h.prefetchCalls, ['prefetch']);
});

test('exitPickerMode：移除全部监听、断开观察器、取消 rAF/定时器并停止预取', () => {
  const removed = [];
  const windowRemoved = [];
  let disconnected = 0;
  let overlayRemoved = 0;
  let stoppedPrefetch = 0;
  let cancelledRaf = 0;
  const cleared = [];
  const body = { style: { userSelect: 'none' } };
  const exit = compile('exitPickerMode', {
    pickerActive: true,
    currentPick: { kind: 'block' },
    currentPdfPara: null,
    pickerLastPointer: { x: 1, y: 2 },
    pickerPendingMove: { x: 1, y: 2 },
    pickerRaf: 7,
    pickerRefreshTimer: 8,
    pickerMutationTimer: 9,
    pickerMutationObserver: { disconnect: () => { disconnected++; } },
    pickerEngine: {},
    fallbackPickerEngine: null,
    cancelAnimationFrame: () => { cancelledRaf++; },
    clearTimeout: (id) => cleared.push(id),
    onPickerMove() {},
    onPickerClick() {},
    onPickerKeyDown() {},
    onPickerMouseDown() {},
    onPickerViewportChange() {},
    onPickerWheel() {},
    document: {
      body,
      removeEventListener: (type, fn, capture) => removed.push({ type, capture })
    },
    window: { removeEventListener: (type) => windowRemoved.push(type) },
    overlay: { remove: () => { overlayRemoved++; } },
    savedUserSelect: 'text',
    stopPickerPrefetch: () => { stoppedPrefetch++; },
    debugLog() {},
    LOG_PREFIX: '[test]'
  });
  exit();
  assert.strictEqual(cancelledRaf, 1, '退出必须取消未执行的 rAF');
  assert.deepStrictEqual(cleared.sort(), [8, 9], '必须清掉 refreshRects 与快照重建的防抖定时器');
  assert.strictEqual(disconnected, 1, '必须断开 MutationObserver');
  assert.strictEqual(overlayRemoved, 1, '必须移除覆盖层');
  assert.strictEqual(body.style.userSelect, 'text', '恢复宿主 user-select');
  assert.strictEqual(stoppedPrefetch, 1, '退出即中止在途预取');
  ['mousemove', 'click', 'keydown', 'mousedown', 'scroll', 'wheel'].forEach((type) => {
    const hit = removed.find((r) => r.type === type);
    assert.ok(hit, `退出必须移除 ${type} 监听`);
    assert.strictEqual(hit.capture, true, `${type} 监听要以 capture 阶段移除`);
  });
  assert.deepStrictEqual(windowRemoved, ['resize']);
});
