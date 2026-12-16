/**
 * 预取策略模块测试（spec #72 / ticket #77）
 *
 * 只测外部可观察行为：
 *  - 门槛：去首尾空白后按**码点**计数 ≤100（代理对算一个）
 *  - 区块/PDF 的代码占位符 `[[cN]]` 按代码实际长度计入（不能被占位符本身的 6 个字符掩盖）
 *  - 门控：开关 + 实际生效模式 + 门槛三者同时成立才预取
 *  - 限流：预取并发上限 2、用户真实请求永远优先、可把某个键提到队首、失败释放槽位
 */
const { test } = require('node:test');
const assert = require('node:assert');

const { PrefetchPolicy } = require('../prefetch-policy.js');

const flush = () => new Promise((r) => setTimeout(r, 0));

/** 可手动放行的 Promise：制造「槽位占满 / 用户请求在跑」 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// ==================== 门槛：码点计数 ====================

test('门槛：去空白后 99 / 100 码点通过，101 不通过', () => {
  assert.equal(PrefetchPolicy.shouldPrefetch('a'.repeat(99)), true);
  assert.equal(PrefetchPolicy.shouldPrefetch('a'.repeat(100)), true);
  assert.equal(PrefetchPolicy.shouldPrefetch('a'.repeat(101)), false);
});

test('门槛：首尾空白不计入长度（100 字 + 包装空白仍通过）', () => {
  assert.equal(PrefetchPolicy.shouldPrefetch('   ' + 'a'.repeat(100) + '\n\t '), true);
  assert.equal(PrefetchPolicy.shouldPrefetch(' '.repeat(20) + 'a'.repeat(101)), false);
});

test('门槛：空串 / 纯空白 / 非字符串一律不预取', () => {
  assert.equal(PrefetchPolicy.shouldPrefetch(''), false);
  assert.equal(PrefetchPolicy.shouldPrefetch('   \n\t '), false);
  assert.equal(PrefetchPolicy.shouldPrefetch(null), false);
  assert.equal(PrefetchPolicy.shouldPrefetch(undefined), false);
  assert.equal(PrefetchPolicy.shouldPrefetch(123), false);
});

test('门槛：代理对按一个码点计（100 个 emoji 通过，101 个不通过）', () => {
  const emoji = '😀'.repeat(100);
  // UTF-16 长度是 200：按代理对（.length）数会误判为超长
  assert.equal(emoji.length, 200);
  assert.equal(PrefetchPolicy.shouldPrefetch(emoji), true);
  assert.equal(PrefetchPolicy.shouldPrefetch('😀'.repeat(101)), false);
  // 中英混排 + emoji：99 个汉字 + 1 个 emoji = 100 码点
  assert.equal(PrefetchPolicy.shouldPrefetch('字'.repeat(99) + '😀'), true);
  assert.equal(PrefetchPolicy.shouldPrefetch('字'.repeat(100) + '😀'), false);
});

// ==================== 门槛：代码占位符按实际长度计入 ====================

test('门槛：代码占位符按代码实际长度计入（不是占位符自身的 6 个字符）', () => {
  const text = 'a'.repeat(50) + '[[c0]]';
  // 字面 52/56 字符：只看字面永远通过；实际 50 + 代码长度才是真门槛
  assert.equal(PrefetchPolicy.shouldPrefetch(text, { codeFragments: ['x'.repeat(50)] }), true);
  assert.equal(PrefetchPolicy.shouldPrefetch(text, { codeFragments: ['x'.repeat(51)] }), false);
});

test('门槛：一句话 + 一大段代码不得被误判为短文本', () => {
  const text = 'Use this command: [[c0]] then restart the service.';
  assert.equal(PrefetchPolicy.shouldPrefetch(text), true, '字面上确实很短');
  assert.equal(PrefetchPolicy.shouldPrefetch(text, { codeFragments: ['x'.repeat(400)] }), false,
    '代码实际长度必须计入');
});

test('门槛：多个占位符各自计入，未提供的片段按占位符字面长度计', () => {
  const text = 'a'.repeat(40) + '[[c0]]' + 'b'.repeat(40) + '[[c1]]';
  assert.equal(PrefetchPolicy.shouldPrefetch(text, { codeFragments: ['x'.repeat(5), 'y'.repeat(5)] }), true,
    '40+5+40+5 = 90');
  assert.equal(PrefetchPolicy.shouldPrefetch(text, { codeFragments: ['x'.repeat(11), 'y'.repeat(10)] }), false,
    '40+11+40+10 = 101');
  // 缺片段：按 `[[c0]]` 自身长度（6）计，不抛错
  assert.equal(PrefetchPolicy.shouldPrefetch('a'.repeat(90) + '[[c0]]'), true);
  assert.equal(PrefetchPolicy.shouldPrefetch('a'.repeat(95) + '[[c0]]'), false);
});

test('门槛：占位符里的 emoji 代码同样按码点计', () => {
  const text = 'a'.repeat(50) + '[[c0]]';
  assert.equal(PrefetchPolicy.shouldPrefetch(text, { codeFragments: ['😀'.repeat(50)] }), true);
  assert.equal(PrefetchPolicy.shouldPrefetch(text, { codeFragments: ['😀'.repeat(100)] }), false);
});

// ==================== 门控：开关 + 实际生效模式 + 门槛 ====================

test('门控：开关关闭时绝不预取（哪怕模式与长度都满足）', () => {
  const decision = PrefetchPolicy.decide({ enabled: false, mode: 'remote', text: 'hello world' });
  assert.deepStrictEqual(decision, { prefetch: false, reason: 'disabled' });
});

test('门控：本地模式绝不预取（哪怕开关打开）', () => {
  const decision = PrefetchPolicy.decide({ enabled: true, mode: 'local', text: 'hello world' });
  assert.deepStrictEqual(decision, { prefetch: false, reason: 'mode' });
});

test('门控：模式未知/缺失按「不预取」处理（宁可不发）', () => {
  assert.deepStrictEqual(PrefetchPolicy.decide({ enabled: true, text: 'hello' }),
    { prefetch: false, reason: 'mode' });
  assert.deepStrictEqual(PrefetchPolicy.decide({ enabled: true, mode: 'degraded', text: 'hello' }),
    { prefetch: false, reason: 'mode' });
});

test('门控：开关打开 + 实际生效远程 + 短文本 → 预取', () => {
  assert.deepStrictEqual(PrefetchPolicy.decide({ enabled: true, mode: 'remote', text: 'hello world' }),
    { prefetch: true, reason: 'ok' });
});

test('门控：超长文本的 reason 是 too-long（可用于不含用户文本的调试日志）', () => {
  assert.deepStrictEqual(PrefetchPolicy.decide({ enabled: true, mode: 'remote', text: 'a'.repeat(101) }),
    { prefetch: false, reason: 'too-long' });
});

test('门控：空文本的 reason 是 empty', () => {
  assert.deepStrictEqual(PrefetchPolicy.decide({ enabled: true, mode: 'remote', text: '  ' }),
    { prefetch: false, reason: 'empty' });
});

test('门控：codeFragments 透传到长度判定', () => {
  const text = 'Run [[c0]] now.';
  assert.equal(PrefetchPolicy.decide({
    enabled: true, mode: 'remote', text, codeFragments: ['x'.repeat(10)],
  }).prefetch, true);
  assert.equal(PrefetchPolicy.decide({
    enabled: true, mode: 'remote', text, codeFragments: ['x'.repeat(200)],
  }).prefetch, false);
});

// ==================== 限流器 ====================

test('限流：预取并发上限为 2，第三个任务排队等待', async () => {
  const limiter = PrefetchPolicy.createLimiter();
  const gates = [deferred(), deferred(), deferred()];
  const started = [];
  const tasks = gates.map((gate, i) => limiter.run(async () => {
    started.push(i);
    await gate.promise;
    return i;
  }));

  await flush();
  assert.deepStrictEqual(started, [0, 1], '前两个立即开始，第三个排队');
  assert.equal(limiter.inflight(), 2);
  assert.equal(limiter.pending(), 1);

  gates[0].resolve();
  await flush();
  assert.deepStrictEqual(started, [0, 1, 2], '槽位空出后排队任务立即开始');
  assert.equal(limiter.inflight(), 2);
  assert.equal(limiter.pending(), 0);

  gates[1].resolve();
  gates[2].resolve();
  assert.deepStrictEqual(await Promise.all(tasks), [0, 1, 2]);
  assert.equal(limiter.inflight(), 0);
  assert.equal(limiter.pending(), 0);
});

test('限流：用户真实请求立即开跑（不等预取槽位）', async () => {
  const limiter = PrefetchPolicy.createLimiter();
  const gates = [deferred(), deferred()];
  limiter.run(async () => { await gates[0].promise; });
  limiter.run(async () => { await gates[1].promise; });
  await flush();
  assert.equal(limiter.inflight(), 2, '预取占满自身 2 路子预算');
  assert.equal(limiter.active(), 2);

  const userGate = deferred();
  let userStarted = false;
  const user = limiter.run(async () => { userStarted = true; await userGate.promise; return 'user'; }, { user: true });
  await flush();
  assert.equal(userStarted, true, '预取占满自身预算时，用户请求仍有总预算可用（立即开跑）');
  assert.equal(limiter.active(), 3, '用户请求计入同一总预算');

  userGate.resolve();
  assert.equal(await user, 'user');
  gates[0].resolve();
  gates[1].resolve();
});

test('限流：用户请求在跑时，排队中的预取让路（槽位空出也不发车）', async () => {
  const limiter = PrefetchPolicy.createLimiter();
  const events = [];
  const prefetchGates = [deferred(), deferred()];
  const queuedGate = deferred();
  const userGate = deferred();

  limiter.run(async () => { events.push('p0-start'); await prefetchGates[0].promise; events.push('p0-end'); });
  limiter.run(async () => { events.push('p1-start'); await prefetchGates[1].promise; events.push('p1-end'); });
  const queued = limiter.run(async () => { events.push('p2-start'); await queuedGate.promise; });
  await flush();
  assert.deepStrictEqual(events, ['p0-start', 'p1-start']);
  assert.equal(limiter.pending(), 1);

  const user = limiter.run(async () => { events.push('user-start'); await userGate.promise; events.push('user-end'); },
    { user: true });
  await flush();
  assert.deepStrictEqual(events, ['p0-start', 'p1-start', 'user-start']);

  // 槽位空出来，但用户请求还在跑 → 排队预取不得开始
  prefetchGates[0].resolve();
  await flush();
  assert.deepStrictEqual(events, ['p0-start', 'p1-start', 'user-start', 'p0-end']);
  assert.equal(limiter.pending(), 1, '排队预取仍在等用户请求结束');

  // 用户请求结束 → 排队预取立即继续
  userGate.resolve();
  await flush();
  assert.deepStrictEqual(events, ['p0-start', 'p1-start', 'user-start', 'p0-end', 'user-end', 'p2-start']);

  prefetchGates[1].resolve();
  queuedGate.resolve();
  await Promise.all([user, queued]);
});

test('限流：bump 把该键的排队任务提到队首（点击优先）', async () => {
  const limiter = PrefetchPolicy.createLimiter(1);
  const gate = deferred();
  const order = [];

  const first = limiter.run(async () => { order.push('first'); await gate.promise; });
  const second = limiter.run(async () => { order.push('second'); }, { key: 'B' });
  const third = limiter.run(async () => { order.push('third'); }, { key: 'C' });
  await flush();
  assert.deepStrictEqual(order, ['first']);
  assert.equal(limiter.pending(), 2);
  assert.equal(limiter.bump('C'), true);
  assert.equal(limiter.bump('missing'), false);

  gate.resolve();
  await Promise.all([first, second, third]);
  assert.deepStrictEqual(order, ['first', 'third', 'second']);
});

test('限流：任务失败同样释放槽位并传播错误', async () => {
  const limiter = PrefetchPolicy.createLimiter(1);
  await assert.rejects(limiter.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(limiter.inflight(), 0);
  assert.equal(await limiter.run(async () => 'ok'), 'ok');
  assert.equal(limiter.inflight(), 0);
});

test('限流：用户请求失败也释放让路状态', async () => {
  // 总并发 2、预取 1：让第一条预取把预取预算占满，第二条排队，用户请求另占一个总槽
  const limiter = PrefetchPolicy.createLimiter(2, 1);
  const gate = deferred();
  const order = [];
  const running = limiter.run(async () => { order.push('prefetch-0'); await gate.promise; });
  const queued = limiter.run(async () => { order.push('prefetch-1'); });
  await flush();

  await assert.rejects(limiter.run(async () => { throw new Error('user-fail'); }, { user: true }), /user-fail/);
  gate.resolve();
  await Promise.all([running, queued]);
  assert.deepStrictEqual(order, ['prefetch-0', 'prefetch-1'], '用户请求失败后排队预取必须能继续');
});

test('限流：max 非法时回落到默认 2 路', async () => {
  const limiter = PrefetchPolicy.createLimiter(0);
  const gates = [deferred(), deferred(), deferred()];
  let started = 0;
  const tasks = gates.map((gate) => limiter.run(async () => { started++; await gate.promise; }));
  await flush();
  assert.equal(started, 2, '0/负数按默认预算处理（预取仍 ≤2 路）');
  gates.forEach((g) => g.resolve());
  await Promise.all(tasks);
});

test('共享限流器：多次取到同一实例（选区与区块预取共用 2 路预算）', () => {
  const first = PrefetchPolicy.getSharedLimiter();
  const second = PrefetchPolicy.getSharedLimiter();
  assert.strictEqual(first, second, '必须共享同一个实例，否则总预取并发会翻倍');
  assert.equal(typeof first.run, 'function');
  assert.equal(first.inflight(), 0);
  assert.equal(PrefetchPolicy.MAX_CONCURRENCY, 6, '全页总并发预算 6 路');
  assert.equal(PrefetchPolicy.MAX_PREFETCH, 2, '预取最多占 2 路');
});

// ==================== 全局请求预算（#72 评审 P1：5 路批量 + 2 路预取 = 7 路） ====================

test('预算：用户请求计入同一总并发，最多 6 路同时在途', async () => {
  const limiter = PrefetchPolicy.createLimiter();
  const gates = Array.from({ length: 7 }, () => deferred());
  const started = [];
  const tasks = gates.map((gate, i) => limiter.run(async () => {
    started.push(i);
    await gate.promise;
  }, { user: true }));
  await flush();

  assert.equal(started.length, 6, '第 7 个用户请求必须等总预算空出槽位');
  assert.equal(limiter.active(), 6);
  assert.equal(limiter.pending(), 1);

  gates[0].resolve();
  await flush();
  assert.deepStrictEqual(started, [0, 1, 2, 3, 4, 5, 6], '槽位空出后排队请求立即发车');
  gates.forEach((g) => g.resolve());
  await Promise.all(tasks);
  assert.equal(limiter.active(), 0);
});

test('预算：整页 5 路用户在跑时，预取不在同一时刻再开 2 路（用户优先）', async () => {
  const limiter = PrefetchPolicy.createLimiter();
  const userGates = Array.from({ length: 5 }, () => deferred());
  const prefetchGates = Array.from({ length: 2 }, () => deferred());
  const userTasks = userGates.map((gate) => limiter.run(async () => { await gate.promise; }, { user: true }));
  let prefetchStarted = 0;
  const prefetchTasks = prefetchGates.map((gate) => limiter.run(async () => {
    prefetchStarted++;
    await gate.promise;
  }));
  await flush();

  assert.equal(limiter.active(), 5, '5 路用户请求占住预算');
  assert.equal(prefetchStarted, 0, '用户请求在跑时预取不发车');
  assert.equal(limiter.pending(), 2);

  // 用户全部完成 → 预取按自身 2 路上限开始
  userGates.forEach((g) => g.resolve());
  await flush();
  assert.equal(prefetchStarted, 2, '用户请求结束后预取才发车，且仍 ≤2 路');
  assert.equal(limiter.active(), 2);
  prefetchGates.forEach((g) => g.resolve());
  await Promise.all(userTasks.concat(prefetchTasks));
});

// ==================== 预取去重（进行中 vs 已完成） ====================
// 同一个页面里重复选中同一段文本时必须区分两种状态：
//  - 进行中：不重复发车（省配额，避免两次在途）；
//  - 已完成：永久去重（否则第二次「命中」预取产物会把未点击结果提升落盘）；
//  - 已取消/失败：必须放行，否则用户再次选中同一段时永远不再预取。

test('预取去重：进行中不重复发车，成功后永久去重', () => {
  const guard = PrefetchPolicy.createPrefetchGuard();
  const token = guard.begin('same text');
  assert.ok(token, '首次开始必须拿到尝试凭据');
  assert.equal(guard.begin('same text'), null, '进行中不得重复发车');
  assert.equal(guard.isRunning('same text'), true);

  guard.succeed('same text', token);
  assert.equal(guard.isRunning('same text'), false);
  assert.equal(guard.begin('same text'), null, '已成功的文本永久去重（再读会误落盘）');
  assert.equal(guard.isDone('same text'), true);
});

test('预取去重：取消/失败后允许再次预取', () => {
  const guard = PrefetchPolicy.createPrefetchGuard();
  const first = guard.begin('retry me');
  guard.fail('retry me', first);
  assert.equal(guard.isRunning('retry me'), false);
  assert.equal(guard.isDone('retry me'), false, '失败不得记成已完成');

  const second = guard.begin('retry me');
  assert.ok(second, '取消/失败后再次选中同一段文本必须能重新预取');
  assert.notStrictEqual(second, first, '每次尝试要有独立凭据');
  guard.succeed('retry me', second);
  assert.equal(guard.begin('retry me'), null);
});

test('预取去重：旧尝试的迟到结算不得清掉新一轮的在途状态', () => {
  const guard = PrefetchPolicy.createPrefetchGuard();
  const older = guard.begin('race');
  guard.fail('race', older);              // 取消旧尝试
  const newer = guard.begin('race');      // 用户再次选中，重新预取
  assert.ok(newer);

  // 旧请求此时才以失败结算：必须被忽略
  guard.fail('race', older);
  assert.equal(guard.isRunning('race'), true, '新尝试仍在途，不能被旧结算删掉');
  assert.equal(guard.begin('race'), null);

  guard.succeed('race', newer);
  assert.equal(guard.isDone('race'), true);
  // 旧尝试迟到的成功同样不得覆盖/回滚状态
  guard.succeed('race', older);
  assert.equal(guard.isDone('race'), true);
});
