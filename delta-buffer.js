/**
 * 增量合并缓冲 — 把高频增量按节流窗口合并成整段写入
 *
 * 场景：流式翻译的增量可能一秒钟几十片，逐片重排 DOM 既浪费时间又会让布局抖动；
 * 弹窗只要求"看得见在长出来"，50ms 的合并窗口足够。完成时整段写一次，
 * 这一次同时承担最终态（读屏播报等由上层负责）。
 *
 * interface:
 *   - create({ interval, onRender }) → { push(delta), finish(text), text(), cancel() }
 *       interval  合并窗口毫秒（默认 50）
 *       onRender  收到**当前累积全文**（渲染方整段重写即可，天然幂等）
 *       push      追加增量；窗口内多次 push 只触发一次 onRender
 *       finish    取消未触发的窗口，用最终全文立即渲染一次（可覆盖累积文本）
 *       text      当前累积文本
 *       cancel    丢弃未触发的渲染（代际失效/错误路径）
 *
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 无 top-level chrome/DOM 依赖。
 */

var DeltaBuffer = (function () {
  var DEFAULT_INTERVAL_MS = 50;

  function create(options) {
    var interval = options && typeof options.interval === 'number' && options.interval >= 0
      ? options.interval
      : DEFAULT_INTERVAL_MS;
    var onRender = options && typeof options.onRender === 'function' ? options.onRender : null;

    var acc = '';
    var timer = null;
    var closed = false;

    function render() {
      timer = null;
      if (closed || !onRender) return;
      onRender(acc);
    }

    function push(delta) {
      if (closed || typeof delta !== 'string' || delta === '') return;
      acc += delta;
      if (timer !== null) return; // 本窗口已有待触发的渲染：合并进去
      timer = setTimeout(render, interval);
    }

    function finish(text) {
      if (closed) return;
      if (typeof text === 'string') acc = text;
      closed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (onRender) onRender(acc);
    }

    function cancel() {
      closed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    }

    return {
      push: push,
      finish: finish,
      text: function () { return acc; },
      cancel: cancel
    };
  }

  return { create: create };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DeltaBuffer: DeltaBuffer };
}
