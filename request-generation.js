/**
 * 请求代际模块 — 判定"这次异步结果是否仍然属于当前请求"
 *
 * 场景：用户连续触发翻译（选中 A → 选中 B），先发起的慢请求可能后返回，
 * 若直接落地就会覆盖更新的结果。调用方在发起请求前 begin() 拿到令牌，
 * 落地前 isCurrent(token) 校验；需要作废全部在途请求时 invalidate()。
 *
 * interface:
 *   - create() → { begin(), invalidate(), isCurrent(token) }
 *       begin()            推进代际并返回新令牌（旧令牌立即失效）——适合"单活跃请求"表面
 *       epoch()            只读取当前代际，不推进——适合"多个并发请求同时有效"表面
 *       invalidate()       推进代际，使所有在途令牌失效（用于"还原"等取消语义）
 *       isCurrent(token)   该令牌是否仍是当前代际
 *
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 无 top-level chrome/DOM 依赖。
 */

var RequestGeneration = (function () {
  function create() {
    var current = 0;

    function begin() {
      current += 1;
      return current;
    }

    function epoch() {
      return current;
    }

    function invalidate() {
      current += 1;
      return current;
    }

    function isCurrent(token) {
      return token === current;
    }

    return { begin: begin, epoch: epoch, invalidate: invalidate, isCurrent: isCurrent };
  }

  return { create: create };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { RequestGeneration: RequestGeneration };
}
