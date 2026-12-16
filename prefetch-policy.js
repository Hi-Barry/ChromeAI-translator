/**
 * 预取策略模块 — 预取门槛、门控与并发预算（纯逻辑）
 *
 * 规格 #72 / ticket #77：选区图标一出现就开始翻候选文本，用户点下去时结果已在手边。
 * 本模块只做三件可纯逻辑判定的事，网络与缓存接线由调用方负责：
 *
 *   1. 门槛 shouldPrefetch(text[, options])：原文去首尾空白后按**码点**计数 ≤ 100。
 *      用码点而不是 String.length 是因为代理对（emoji、部分生僻字）会被算成两个字符，
 *      门槛会误伤；区块/PDF 路径的 `[[cN]]` 代码占位符按**代码实际长度**计入
 *      （options.codeFragments），否则「一句话 + 一大段代码」会被误判成短文本。
 *   2. 门控 decide({ enabled, mode, text, codeFragments })：开关 + **实际生效模式**
 *      （不是用户偏好模式：远程无 Key 时后台实际跑本地）+ 门槛，三者同时成立才预取。
 *      返回 { prefetch, reason }：reason 可进调试日志，且永远不含用户文本。
 *   3. 限流 createLimiter(max?, prefetchMax?)：**全页总并发预算**（默认 6 路），用户真实请求
 *      也计入同一预算（整页批量 5 路 + 预取 2 路 = 7 路的老问题）；预取最多占 2 路
 *      （prefetchMax），且用户请求在跑或排队时预取不发车（用户优先）。
 *      run(fn, { user: true }) 排队等待空槽（优先于预取）；run(fn, { key }) 的预取
 *      任务可用 bump(key) 提到队首（点击优先）。
 *
 * interface:
 *   PrefetchPolicy.MAX_CHARS            = 100
 *   PrefetchPolicy.MAX_CONCURRENCY      = 6   全页总并发（用户请求 + 预取）
 *   PrefetchPolicy.MAX_PREFETCH         = 2   其中预取最多占几路
 *   PrefetchPolicy.shouldPrefetch(text, options?) -> boolean
 *       options.codeFragments: string[]  `[[cN]]` 按 codeFragments[N] 的实际长度计入；
 *                                        缺该索引时按占位符自身长度计（不抛错）
 *       options.maxChars: number         覆盖默认门槛（测试/#78 复用）
 *   PrefetchPolicy.decide({ enabled, mode, text, codeFragments?, maxChars? })
 *       -> { prefetch: boolean, reason: 'ok'|'disabled'|'mode'|'empty'|'too-long' }
 *   PrefetchPolicy.createLimiter(max?, prefetchMax?) -> {
 *       run(fn, options?) -> Promise   options.user = 用户真实请求（计入总预算、优先占槽）
 *                                      options.key  = 队列键（bump 用）
 *       bump(key) -> boolean           把该键的排队任务移到队首（已在队首/不存在时 false/true）
 *       inflight() -> number           正在执行的**预取**数（恒 ≤ prefetchMax）
 *       active() -> number             正在执行的全部请求数（恒 ≤ max）
 *       pending() -> number            排队等待中的请求数（用户 + 预取）
 *   }
 *   PrefetchPolicy.getSharedLimiter() -> limiter
 *       全页共享的请求预算（同一隔离世界内选区预取、选段模式/PDF 预取与批量翻译
 *       共用 6 路总预算、预取最多 2 路；各自的预取不单独开预算，否则总并发会翻倍）
 *   PrefetchPolicy.createPrefetchGuard() -> {
 *       begin(key) -> token|null   开始一次预取尝试；同一键已在途/已成功时返回 null
 *       succeed(key, token)        标记本次尝试成功（此后永久去重）
 *       fail(key, token)           取消/失败：释放本次尝试，允许再次预取
 *       isRunning(key) / isDone(key)
 *   }
 *       只放行「取消/失败后重试」，不把失败也记成「取过」；旧尝试的迟到结算
 *       不会清掉新一轮的在途状态（凭据不匹配即忽略）。
 *
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 无 top-level chrome/DOM 依赖，纯逻辑。
 */

var PrefetchPolicy = (function () {
  // 模式常量单点来自 config.js（浏览器 window.TRANSLATION_MODE / node require）
  var configModule;
  if (typeof module !== 'undefined' && module.exports) {
    configModule = require('./config.js');
  } else {
    configModule = globalThis;
  }
  var TRANSLATION_MODE = configModule.TRANSLATION_MODE || { LOCAL: 'local', REMOTE: 'remote' };
  // 原文去首尾空白后按码点计数的上限（spec #72 决策 14）
  var MAX_CHARS = 100;
  // 全页请求预算：总并发 6 路（用户请求也计入，整页 5 路 + 预取 2 路 = 7 路是缺陷），
  // 其中预取最多占 2 路（spec #72 决策 19）
  var MAX_CONCURRENCY = 6;
  var MAX_PREFETCH = 2;
  // 与 code-fragments.js 同一占位符格式 `[[c0]]`（这里不依赖该模块，避免循环引用）
  var PLACEHOLDER_RE = /\[\[c(\d+)\]\]/g;

  /** 码点计数：代理对算一个（Array.from 按码点迭代） */
  function countCodePoints(text) {
    return Array.from(String(text)).length;
  }

  /**
   * 长度测量：把 `[[cN]]` 展开成代码片段的实际长度后再数码点
   * @param {string} text 已去首尾空白的原文
   * @param {string[]} [fragments] 代码片段实际内容（占位符序号对应）
   * @returns {number}
   */
  function measure(text, fragments) {
    var list = Array.isArray(fragments) ? fragments : [];
    var total = 0;
    var lastIndex = 0;
    var match;
    PLACEHOLDER_RE.lastIndex = 0;
    while ((match = PLACEHOLDER_RE.exec(text)) !== null) {
      total += countCodePoints(text.slice(lastIndex, match.index));
      var fragment = list[Number(match[1])];
      // 缺片段（调用方忘了传/索引越界）按占位符字面长度计：宁可多算，也不静默少算
      total += countCodePoints(fragment === undefined || fragment === null ? match[0] : String(fragment));
      lastIndex = match.index + match[0].length;
    }
    total += countCodePoints(text.slice(lastIndex));
    return total;
  }

  /**
   * 长度门槛：去首尾空白后按码点 ≤ 100（占位符按代码实际长度计入）
   * @param {string} text
   * @param {{codeFragments?: string[], maxChars?: number}} [options]
   * @returns {boolean}
   */
  function shouldPrefetch(text, options) {
    if (typeof text !== 'string') return false;
    var trimmed = text.trim();
    if (!trimmed) return false;
    var opts = options || {};
    var max = typeof opts.maxChars === 'number' ? opts.maxChars : MAX_CHARS;
    return measure(trimmed, opts.codeFragments) <= max;
  }

  /**
   * 完整门控：开关 + 实际生效模式 + 长度门槛
   * @param {{enabled: boolean, mode: string, text: string,
   *          codeFragments?: string[], maxChars?: number}} options
   * @returns {{prefetch: boolean, reason: string}}
   */
  function decide(options) {
    var opts = options || {};
    if (!opts.enabled) return { prefetch: false, reason: 'disabled' };
    // 只认「实际生效模式」：远程无 Key 时后台实际跑本地，预取在本地是负收益
    if (opts.mode !== TRANSLATION_MODE.REMOTE) return { prefetch: false, reason: 'mode' };
    if (typeof opts.text !== 'string' || !opts.text.trim()) return { prefetch: false, reason: 'empty' };
    if (!shouldPrefetch(opts.text, opts)) return { prefetch: false, reason: 'too-long' };
    return { prefetch: true, reason: 'ok' };
  }

  /**
   * 请求限流器：全页总并发预算 + 预取子预算 + 用户请求优先。
   *
   * 用户真实请求同样要占槽（否则 5 路批量 + 2 路预取 = 7 路）；同一条队列上的用户
   * 请求先发车，用户请求在跑或排队时预取一律不发新的（在途的预取不打断）。
   *
   * @param {number} [max] 全页总并发（非法值回落到 MAX_CONCURRENCY）
   * @param {number} [prefetchMax] 预取并发（非法值回落到 MAX_PREFETCH，且不超过 max）
   */
  function createLimiter(max, prefetchMax) {
    var limit = typeof max === 'number' && max >= 1 ? Math.floor(max) : MAX_CONCURRENCY;
    var prefetchLimit = typeof prefetchMax === 'number' && prefetchMax >= 1
      ? Math.floor(prefetchMax)
      : MAX_PREFETCH;
    if (prefetchLimit > limit) prefetchLimit = limit;
    var active = 0;           // 正在执行的全部请求（用户 + 预取）
    var activePrefetch = 0;   // 其中预取的数量
    var activeUsers = 0;      // 其中用户真实请求的数量
    var userQueue = [];       // 待发车的用户请求（优先）
    var prefetchQueue = [];   // 待发车的预取（{ key, fn, resolve, reject }）

    function finish(isPrefetch) {
      active--;
      if (isPrefetch) activePrefetch--;
      else activeUsers--;
      pump();
    }

    function start(entry, isPrefetch) {
      active++;
      if (isPrefetch) activePrefetch++;
      else activeUsers++;
      Promise.resolve()
        .then(function () { return entry.fn(); })
        .then(function (value) {
          finish(isPrefetch);
          entry.resolve(value);
        }, function (error) {
          finish(isPrefetch);
          entry.reject(error);
        });
    }

    /**
     * 发车：先填用户请求；用户请求在跑或排队时，预取一律让路
     * （在途的预取不打断，只停发新的）。
     */
    function pump() {
      while (active < limit && userQueue.length > 0) {
        start(userQueue.shift(), false);
      }
      if (activeUsers > 0 || userQueue.length > 0) return;
      while (active < limit && activePrefetch < prefetchLimit && prefetchQueue.length > 0) {
        start(prefetchQueue.shift(), true);
      }
    }

    /**
     * @param {Function} fn 任务（返回 Promise 或值）
     * @param {{user?: boolean, key?: string}} [options]
     *        user=true：用户真实请求（计入总预算；空槽优先给它，预取让路）
     *        key：队列键，供 bump(key) 提优先级
     * @returns {Promise}
     */
    function run(fn, options) {
      var opts = options || {};
      var entry = { fn: fn, resolve: null, reject: null };
      if (opts.user) {
        return new Promise(function (resolve, reject) {
          entry.resolve = resolve;
          entry.reject = reject;
          userQueue.push(entry);
          pump();
        });
      }
      return new Promise(function (resolve, reject) {
        entry.key = opts.key === undefined || opts.key === null ? null : String(opts.key);
        entry.resolve = resolve;
        entry.reject = reject;
        prefetchQueue.push(entry);
        pump();
      });
    }

    /** 把某个键的排队预取提到队首（点击命中排队中的预取时用）；已在队首返回 true */
    function bump(key) {
      if (key === undefined || key === null) return false;
      var target = String(key);
      for (var i = 0; i < prefetchQueue.length; i++) {
        if (prefetchQueue[i].key !== target) continue;
        if (i === 0) return true;
        prefetchQueue.unshift(prefetchQueue.splice(i, 1)[0]);
        return true;
      }
      return false;
    }

    return {
      run: run,
      bump: bump,
      inflight: function () { return activePrefetch; },
      active: function () { return active; },
      pending: function () { return userQueue.length + prefetchQueue.length; }
    };
  }

  /**
   * 全页共享的预取限流器（惰性单例）。
   * 选区（content.js）与区块/PDF（page-translate.js）在同一隔离世界共享全局，
   * 各自 createLimiter 会让「预取最多两路」变成四路；统一从这里取。
   */
  var sharedLimiter = null;

  function getSharedLimiter() {
    if (!sharedLimiter) sharedLimiter = createLimiter(MAX_CONCURRENCY, MAX_PREFETCH);
    return sharedLimiter;
  }

  /**
   * 预取去重状态机：区分「进行中」与「已完成」。
   *
   * 只用一个 Set 记「预取过」会把取消/失败也永久记住，用户再次选中同一段文本
   * 就再也不预取；反过来，把已完成也释放掉，第二次读取预取产物会让未点击的结果
   * 在缓存读路径被提升落盘。两者都必须避免，所以状态分成 running / done：
   *  - begin 只放行全新的键；running 与 done 都返回 null；
   *  - fail 只在凭据匹配时释放（旧尝试的迟到结算不得清掉新尝试的在途状态）；
   *  - succeed 只在凭据匹配时把 running 转为 done（此后不再发车）。
   */
  function createPrefetchGuard() {
    var states = new Map(); // key → { status: 'running'|'done', token }
    var seq = 0;

    function keyOf(key) {
      return String(key);
    }

    function begin(key) {
      var id = keyOf(key);
      if (states.has(id)) return null;
      var token = ++seq;
      states.set(id, { status: 'running', token: token });
      return token;
    }

    function stateFor(key, token) {
      var state = states.get(keyOf(key));
      if (!state || state.token !== token) return null;
      return state;
    }

    function succeed(key, token) {
      var state = stateFor(key, token);
      if (!state || state.status !== 'running') return false;
      state.status = 'done';
      return true;
    }

    function fail(key, token) {
      var state = stateFor(key, token);
      if (!state || state.status !== 'running') return false;
      states.delete(keyOf(key));
      return true;
    }

    function isRunning(key) {
      var state = states.get(keyOf(key));
      return !!state && state.status === 'running';
    }

    function isDone(key) {
      var state = states.get(keyOf(key));
      return !!state && state.status === 'done';
    }

    return {
      begin: begin,
      succeed: succeed,
      fail: fail,
      isRunning: isRunning,
      isDone: isDone
    };
  }

  return {
    MAX_CHARS: MAX_CHARS,
    MAX_CONCURRENCY: MAX_CONCURRENCY,
    MAX_PREFETCH: MAX_PREFETCH,
    countCodePoints: countCodePoints,
    shouldPrefetch: shouldPrefetch,
    decide: decide,
    createLimiter: createLimiter,
    createPrefetchGuard: createPrefetchGuard,
    getSharedLimiter: getSharedLimiter
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { PrefetchPolicy: PrefetchPolicy };
}
