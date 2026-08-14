/**
 * T6a - 消息协议模块测试
 * 只测模块界面外部行为：广播核对三路径 + 扩展页判定
 * （注入假 chrome.tabs 模拟扩展页上下文）
 */
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { MessageUtils } = require('../message-utils.js');

let fakeGetCurrent = null;

beforeEach(() => {
  fakeGetCurrent = null;
  global.chrome = {
    tabs: {
      getCurrent(cb) {
        if (fakeGetCurrent) {
          cb(fakeGetCurrent());
          return;
        }
        throw new Error('chrome.tabs.getCurrent unavailable');
      }
    }
  };
});

function collect() {
  const calls = [];
  return {
    sendResponse: (r) => calls.push(r),
    calls
  };
}

test('无 _targetTabId：直接调用 handler（content script 直投）', () => {
  const { sendResponse, calls } = collect();
  let handled = false;
  const ret = MessageUtils.handleTabMessage({ action: 'x' }, {}, sendResponse, (sr) => {
    handled = true;
    sr({ success: true });
  });
  assert.strictEqual(ret, true);
  assert.strictEqual(handled, true);
  assert.deepStrictEqual(calls, [{ success: true }]);
});

test('_targetTabId 命中：调用 handler', () => {
  fakeGetCurrent = () => ({ id: 42 });
  const { sendResponse, calls } = collect();
  let handled = false;
  MessageUtils.handleTabMessage({ action: 'x', _targetTabId: 42 }, {}, sendResponse, (sr) => {
    handled = true;
    sr({ success: true });
  });
  assert.strictEqual(handled, true);
  assert.deepStrictEqual(calls, [{ success: true }]);
});

test('_targetTabId 未命中：响应 skipped，不调用 handler', () => {
  fakeGetCurrent = () => ({ id: 7 });
  const { sendResponse, calls } = collect();
  let handled = false;
  MessageUtils.handleTabMessage({ action: 'x', _targetTabId: 42 }, {}, sendResponse, () => {
    handled = true;
  });
  assert.strictEqual(handled, false);
  assert.deepStrictEqual(calls, [{ success: false, skipped: true }]);
});

test('tabs.getCurrent 不可用时放行（fallback 直投）', () => {
  // fakeGetCurrent 为 null → throw → 放行
  const { sendResponse, calls } = collect();
  let handled = false;
  MessageUtils.handleTabMessage({ action: 'x', _targetTabId: 42 }, {}, sendResponse, (sr) => {
    handled = true;
    sr({ success: true });
  });
  assert.strictEqual(handled, true);
  assert.deepStrictEqual(calls, [{ success: true }]);
});

test('isExtensionPage 判定', () => {
  assert.strictEqual(MessageUtils.isExtensionPage({ url: 'chrome-extension://abc/pdf-viewer.html' }), true);
  assert.strictEqual(MessageUtils.isExtensionPage({ url: 'https://example.com' }), false);
  assert.strictEqual(MessageUtils.isExtensionPage({ url: 'file:///x.pdf' }), false);
  assert.strictEqual(MessageUtils.isExtensionPage({}), false);
  assert.strictEqual(MessageUtils.isExtensionPage(null), false);
});
