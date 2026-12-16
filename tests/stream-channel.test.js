/**
 * 长连接通道模块测试 — 请求标识（requestId）与请求生命周期绑定
 *
 * 接缝：注入 fake Port（与 chrome.runtime.Port 同形状）与注入的 translate 实现，
 * 只断言外部可观察行为——发出/收到的消息、回调次序、Promise 成败，不碰内部状态。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { StreamChannel } = require('../stream-channel.js');

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('模块头注释与实现一致：cancel 时点齐全，写清「断开时发不出 cancel」', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'stream-channel.js'), 'utf8');
  assert.ok(!src.includes('只在三个时点'), 'cancel 时点早已不止三个，注释不得留在旧版本');
  ['弹窗关闭', '重新翻译/清除', '选段模式退出', 'PDF 翻页'].forEach((point) => {
    assert.ok(src.includes(point), `cancel 时点缺少「${point}」`);
  });
  assert.match(src, /断开时客户端\*\*发不出\*\* cancel|发不出\*\* cancel/,
    '必须写清断开后客户端发不出 cancel（由服务端 onDisconnect 统一中止）');
  assert.match(src, /onDisconnect/, '必须指出断线清理发生在服务端 onDisconnect');
  // 客户端方法都保留了，且头注释写清了各自用途（translate/cancelAll/dispose 生产调用方少）
  assert.match(src, /translate → Promise/, 'translate 的用途必须写清');
  assert.match(src, /cancelAll →/, 'cancelAll 的用途与限制必须写清');
  assert.match(src, /dispose\s*→/, 'dispose 的用途必须写清');
});

/** 与 chrome.runtime.Port 同形状的假端口：可驱动收消息/断开，记录发出的消息 */
function fakePort(name) {
  const messageListeners = [];
  const disconnectListeners = [];
  const port = {
    name: name || StreamChannel.PORT_NAME,
    sent: [],
    postMessage(msg) {
      port.sent.push(msg);
    },
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    // 测试驱动：模拟后台推消息 / 连接断开
    emit(msg) {
      messageListeners.forEach((fn) => fn(msg));
    },
    drop() {
      disconnectListeners.forEach((fn) => fn());
    }
  };
  return port;
}

// ==================== 客户端（内容脚本侧） ====================

function setupClient() {
  const ports = [];
  const client = StreamChannel.createClient({
    connect: function () {
      const port = fakePort();
      ports.push(port);
      return port;
    }
  });
  return { client, ports };
}

test('客户端：translate 发出带 requestId 的请求，增量回调与完成按 requestId 路由', async () => {
  const { client, ports } = setupClient();
  const deltas = [];
  const done = client.translate('Hello', { onDelta: (d) => deltas.push(d) });
  await tick();

  const request = ports[0].sent[0];
  assert.equal(request.type, 'translate');
  assert.equal(request.text, 'Hello');
  assert.equal(typeof request.requestId, 'string');
  assert.ok(request.requestId.length > 0);

  ports[0].emit({ type: 'delta', requestId: request.requestId, delta: '你' });
  ports[0].emit({ type: 'delta', requestId: request.requestId, delta: '好' });
  ports[0].emit({ type: 'done', requestId: request.requestId, translation: '你好', mode: 'remote' });

  assert.deepEqual(deltas, ['你', '好']);
  assert.deepEqual(await done, { translation: '你好', mode: 'remote' });
});

test('客户端：两个并发请求各收自己的增量与结果（不串台）', async () => {
  const { client, ports } = setupClient();
  const got = { a: [], b: [] };
  const a = client.translate('AAA', { onDelta: (d) => got.a.push(d) });
  const b = client.translate('BBB', { onDelta: (d) => got.b.push(d) });
  await tick();

  const [reqA, reqB] = ports[0].sent;
  assert.notEqual(reqA.requestId, reqB.requestId, '并发请求必须使用不同标识');

  // 交错推送：B 的增量不得落进 A
  ports[0].emit({ type: 'delta', requestId: reqB.requestId, delta: 'b1' });
  ports[0].emit({ type: 'delta', requestId: reqA.requestId, delta: 'a1' });
  ports[0].emit({ type: 'delta', requestId: reqB.requestId, delta: 'b2' });
  ports[0].emit({ type: 'done', requestId: reqB.requestId, translation: 'BBB译', mode: 'remote' });
  ports[0].emit({ type: 'done', requestId: reqA.requestId, translation: 'AAA译', mode: 'local' });

  assert.deepEqual(got.a, ['a1']);
  assert.deepEqual(got.b, ['b1', 'b2']);
  assert.deepEqual(await a, { translation: 'AAA译', mode: 'local' });
  assert.deepEqual(await b, { translation: 'BBB译', mode: 'remote' });
});

test('客户端：未知 requestId 与重复 done 被忽略（只结算一次）', async () => {
  const { client, ports } = setupClient();
  const deltas = [];
  const done = client.translate('Hello', { onDelta: (d) => deltas.push(d) });
  await tick();
  const { requestId } = ports[0].sent[0];

  ports[0].emit({ type: 'delta', requestId: 'bogus', delta: '不该出现' });
  ports[0].emit({ type: 'done', requestId: 'bogus', translation: '不该出现' });
  ports[0].emit({ type: 'done', requestId, translation: '译文', mode: 'remote' });
  ports[0].emit({ type: 'done', requestId, translation: '第二次', mode: 'remote' });

  assert.deepEqual(deltas, []);
  assert.deepEqual(await done, { translation: '译文', mode: 'remote' });
});

test('客户端：后台翻译失败以普通错误拒绝（不是传输错误，调用方不得降级重发）', async () => {
  const { client, ports } = setupClient();
  const done = client.translate('Hello');
  await tick();
  const { requestId } = ports[0].sent[0];
  ports[0].emit({ type: 'error', requestId, error: 'API密钥未设置' });

  await assert.rejects(done, (err) => {
    assert.equal(err.message, 'API密钥未设置');
    assert.notEqual(err.transport, true);
    return true;
  });
});

test('客户端：长连接断开时在途请求以 transport 错误拒绝，下一次重新建连', async () => {
  const { client, ports } = setupClient();
  const first = client.translate('Hello');
  await tick();
  ports[0].drop();

  await assert.rejects(first, (err) => err.transport === true);

  const second = client.translate('World');
  await tick();
  assert.equal(ports.length, 2, '断开后下一次 translate 应重新建连');
  const { requestId } = ports[1].sent[0];
  ports[1].emit({ type: 'done', requestId, translation: '世界', mode: 'remote' });
  assert.deepEqual(await second, { translation: '世界', mode: 'remote' });
});

test('客户端：建连失败时以 transport 错误拒绝（供调用方降级到一次性通道）', async () => {
  const client = StreamChannel.createClient({
    connect: function () {
      throw new Error('Extension context invalidated');
    }
  });
  await assert.rejects(client.translate('Hello'), (err) => err.transport === true);
});

test('客户端：多次 translate 复用同一条长连接', async () => {
  const { client, ports } = setupClient();
  const a = client.translate('A');
  const b = client.translate('B');
  await tick();
  assert.equal(ports.length, 1, '一条长连接承载多个请求（按 requestId 区分）');
  [a, b].forEach((p) => p.catch(() => {}));
  client.dispose();
});

// ==================== 服务端（后台侧） ====================

/** 可控的翻译实现：记录调用，手动决定何时推增量/完成 */
function setupServer() {
  const calls = [];
  const server = StreamChannel.createServer({
    translate: function (text, handlers) {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      calls.push({ text, handlers, resolve, reject });
      return promise;
    }
  });
  return { server, calls };
}

test('服务端：请求标识与生命周期绑定——增量/完成都带同一个 requestId', async () => {
  const { server, calls } = setupServer();
  const port = fakePort();
  server.handlePort(port);

  port.emit({ type: 'translate', requestId: 'r1', text: 'Hello' });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, 'Hello');

  calls[0].handlers.onDelta('你');
  calls[0].handlers.onDelta('好');
  calls[0].resolve({ translation: '你好', mode: 'remote' });
  await tick();

  assert.deepEqual(port.sent, [
    { type: 'delta', requestId: 'r1', delta: '你' },
    { type: 'delta', requestId: 'r1', delta: '好' },
    { type: 'done', requestId: 'r1', translation: '你好', mode: 'remote' }
  ]);
});

test('服务端：两个并发请求的增量按各自 requestId 推送（不串台）', async () => {
  const { server, calls } = setupServer();
  const port = fakePort();
  server.handlePort(port);

  port.emit({ type: 'translate', requestId: 'r1', text: 'A' });
  port.emit({ type: 'translate', requestId: 'r2', text: 'B' });
  await tick();
  assert.equal(calls.length, 2);

  calls[0].handlers.onDelta('a1');
  calls[1].handlers.onDelta('b1');
  calls[0].resolve({ translation: 'A译', mode: 'remote' });
  calls[1].reject(new Error('B失败'));
  await tick();

  assert.deepEqual(port.sent, [
    { type: 'delta', requestId: 'r1', delta: 'a1' },
    { type: 'delta', requestId: 'r2', delta: 'b1' },
    { type: 'done', requestId: 'r1', translation: 'A译', mode: 'remote' },
    { type: 'error', requestId: 'r2', error: 'B失败' }
  ]);
});

test('服务端：同一连接内重复 requestId 只触发一次翻译', async () => {
  const { server, calls } = setupServer();
  const port = fakePort();
  server.handlePort(port);
  port.emit({ type: 'translate', requestId: 'r1', text: 'Hello' });
  port.emit({ type: 'translate', requestId: 'r1', text: 'Hello' });
  await tick();
  assert.equal(calls.length, 1);
});

test('服务端：连接断开后不再推送迟到的增量/完成，也不抛错', async () => {
  const { server, calls } = setupServer();
  const port = fakePort();
  server.handlePort(port);
  port.emit({ type: 'translate', requestId: 'r1', text: 'Hello' });
  await tick();

  port.drop();
  calls[0].handlers.onDelta('迟到增量');
  calls[0].resolve({ translation: '迟到完成', mode: 'remote' });
  await tick();
  assert.deepEqual(port.sent, []);
});

test('服务端：不同连接上的同一 requestId 互不影响（标识只在连接内唯一）', async () => {
  const { server, calls } = setupServer();
  const portA = fakePort();
  const portB = fakePort();
  server.handlePort(portA);
  server.handlePort(portB);

  portA.emit({ type: 'translate', requestId: 'same', text: 'A' });
  portB.emit({ type: 'translate', requestId: 'same', text: 'B' });
  await tick();
  assert.equal(calls.length, 2, '两个连接各自维护在途表');

  calls[0].resolve({ translation: 'A译', mode: 'remote' });
  await tick();
  assert.deepEqual(portA.sent, [{ type: 'done', requestId: 'same', translation: 'A译', mode: 'remote' }]);
  assert.deepEqual(portB.sent, []);
});

// ==================== 中止：按请求标识持有中止句柄（只在三个时点触发） ====================

test('服务端：连接断开 → 该连接上所有在途请求的中止信号被触发（并丢弃迟到消息）', async () => {
  const signals = [];
  const server = StreamChannel.createServer({
    translate: function (text, handlers) {
      signals.push(handlers.signal);
      return new Promise(function () {}); // 永不结算：模拟长请求
    }
  });
  const port = fakePort();
  server.handlePort(port);
  port.emit({ type: 'translate', requestId: 'r1', text: 'A' });
  port.emit({ type: 'translate', requestId: 'r2', text: 'B' });
  await tick();
  assert.equal(signals.length, 2);
  assert.equal(signals[0].aborted, false);

  port.drop();
  assert.equal(signals[0].aborted, true, '断开的连接上所有在途请求必须被中止');
  assert.equal(signals[1].aborted, true);
});

test('服务端：收到 cancel 消息 → 只中止该 requestId，且此后不再推送任何消息', async () => {
  const { server, calls } = setupServer();
  const port = fakePort();
  server.handlePort(port);
  port.emit({ type: 'translate', requestId: 'r1', text: 'A' });
  port.emit({ type: 'translate', requestId: 'r2', text: 'B' });
  await tick();

  port.emit({ type: 'cancel', requestId: 'r1' });
  assert.equal(calls[0].handlers.signal.aborted, true, 'cancel 必须中止对应请求');
  assert.equal(calls[1].handlers.signal.aborted, false, '不得误伤其它请求');

  // 被取消的请求即使底层还在吐增量、甚至最终报错，也不得再推给客户端
  calls[0].handlers.onDelta('迟到增量');
  calls[0].reject(new Error('aborted'));
  calls[1].handlers.onDelta('b1');
  await tick();
  assert.deepEqual(port.sent, [{ type: 'delta', requestId: 'r2', delta: 'b1' }]);
});

test('服务端：cancel 后同一 requestId 可重新发起（新请求不复用旧中止状态）', async () => {
  const { server, calls } = setupServer();
  const port = fakePort();
  server.handlePort(port);
  port.emit({ type: 'translate', requestId: 'r1', text: 'A' });
  await tick();
  port.emit({ type: 'cancel', requestId: 'r1' });
  calls[0].reject(new Error('aborted'));
  await tick();

  port.emit({ type: 'translate', requestId: 'r1', text: 'A2' });
  await tick();
  assert.equal(calls.length, 2, '取消后同一标识的下一次请求必须重新执行');
  assert.equal(calls[1].handlers.signal.aborted, false);
});

test('服务端：错误消息携带已累积的部分内容（UI 保留半截）', async () => {
  const { server, calls } = setupServer();
  const port = fakePort();
  server.handlePort(port);
  port.emit({ type: 'translate', requestId: 'r1', text: 'A' });
  await tick();
  const err = new Error('请求超时（30000ms）');
  err.partial = '半截译文';
  calls[0].reject(err);
  await tick();
  assert.deepEqual(port.sent, [{ type: 'error', requestId: 'r1', error: '请求超时（30000ms）', partial: '半截译文' }]);
});

// ==================== 思考阶段心跳：推理增量 →「思考中 · Ns」 ====================

test('服务端：推理阶段每秒推一次 thinking 心跳，正文首字到达后停止', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { server, calls } = setupServer();
  const port = fakePort();
  server.handlePort(port);
  port.emit({ type: 'translate', requestId: 'r1', text: 'A' });
  await tick();

  calls[0].handlers.onReasoning('想');
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  calls[0].handlers.onDelta('译');
  t.mock.timers.tick(1000);
  calls[0].resolve({ translation: '译', mode: 'remote' });
  await tick();

  assert.deepEqual(port.sent, [
    { type: 'thinking', requestId: 'r1', seconds: 1 },
    { type: 'thinking', requestId: 'r1', seconds: 2 },
    { type: 'delta', requestId: 'r1', delta: '译' },
    { type: 'done', requestId: 'r1', translation: '译', mode: 'remote' }
  ], '思考中只报计时（不包含推理原文），正文到达后心跳停止');
});

test('服务端：没有推理阶段时不产生 thinking 消息（非思考模型不做无意义心跳）', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { server, calls } = setupServer();
  const port = fakePort();
  server.handlePort(port);
  port.emit({ type: 'translate', requestId: 'r1', text: 'A' });
  await tick();
  t.mock.timers.tick(3000);
  calls[0].resolve({ translation: '译', mode: 'remote' });
  await tick();
  assert.deepEqual(port.sent, [{ type: 'done', requestId: 'r1', translation: '译', mode: 'remote' }]);
});

test('服务端：cancel 时思考心跳立即停止（不留悬空定时器）', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { server, calls } = setupServer();
  const port = fakePort();
  server.handlePort(port);
  port.emit({ type: 'translate', requestId: 'r1', text: 'A' });
  await tick();
  calls[0].handlers.onReasoning('想');
  t.mock.timers.tick(1000);
  port.emit({ type: 'cancel', requestId: 'r1' });
  t.mock.timers.tick(5000);
  assert.deepEqual(port.sent, [{ type: 'thinking', requestId: 'r1', seconds: 1 }]);
});

// ==================== 客户端：取消句柄 / 重连退避 / 迟到消息 ====================

test('客户端：request() 返回可取消的句柄，取消后不再回调增量并以 cancelled 拒绝', async () => {
  const { client, ports } = setupClient();
  const deltas = [];
  const handle = client.request('Hello', { onDelta: (d) => deltas.push(d) });
  await tick();
  const { requestId } = ports[0].sent[0];

  ports[0].emit({ type: 'delta', requestId, delta: 'a' });
  handle.cancel();
  const err = await handle.promise.then(() => null).catch((e) => e);
  assert.equal(err && err.cancelled, true, '取消必须与失败区分（上层静默处理）');

  ports[0].emit({ type: 'delta', requestId, delta: '迟到' });
  ports[0].emit({ type: 'done', requestId, translation: '迟到', mode: 'remote' });
  assert.deepEqual(deltas, ['a'], '取消后不得再回调增量');
  assert.deepEqual(ports[0].sent[1], { type: 'cancel', requestId }, '取消必须通知后台中止在途请求');
});

test('客户端：cancelAll 取消全部在途请求（弹窗关闭时使用）', async () => {
  const { client, ports } = setupClient();
  const a = client.request('A');
  const b = client.request('B');
  await tick();
  client.cancelAll();
  const errors = await Promise.all([a.promise, b.promise].map((p) => p.then(() => null).catch((e) => e)));
  assert.deepEqual(errors.map((e) => e && e.cancelled), [true, true]);
  assert.equal(ports[0].sent.filter((m) => m.type === 'cancel').length, 2, '每个在途请求都要通知后台');
});

test('客户端：连接断开后迟到推送不得写进回调（SW 被回收后的幽灵消息）', async () => {
  const { client, ports } = setupClient();
  const deltas = [];
  const handle = client.request('Hello', { onDelta: (d) => deltas.push(d) });
  await tick();
  const { requestId } = ports[0].sent[0];
  const oldPort = ports[0];

  oldPort.drop();
  await assert.rejects(handle.promise, (err) => err.transport === true);
  // 后台换了一个 SW 实例，旧端口上残留的推送迟到到达
  oldPort.emit({ type: 'delta', requestId, delta: '幽灵增量' });
  oldPort.emit({ type: 'done', requestId, translation: '幽灵译文', mode: 'remote' });
  assert.deepEqual(deltas, [], '断开的旧端口上的迟到消息必须被丢弃');
});

test('客户端：可选重连退避——连续建连失败时按指数退避，成功后退避重置', async () => {
  let connects = 0;
  const client = StreamChannel.createClient({
    connect: function () {
      connects++;
      if (connects <= 2) throw new Error('Extension context invalidated');
      return fakePort();
    },
    reconnectDelayMs: 30,
    maxReconnectDelayMs: 60
  });

  await assert.rejects(client.translate('A'), (err) => err.transport === true);
  assert.equal(connects, 1);

  // 退避窗口内：下一次请求不得立刻重连（请求保持挂起：没有 done 消息）
  const second = client.translate('B').catch((e) => e);
  assert.equal(connects, 1, '退避窗口内不得立刻重连');
  await sleep(40);
  assert.equal(connects, 2, '退避到期后自动重连');

  // 第二次失败后窗口翻倍（60ms → 上限 60ms）：立刻再请求仍不应重连
  const third = client.translate('C').catch((e) => e);
  assert.equal(connects, 2);
  await sleep(30);
  assert.equal(connects, 2, '翻倍后的退避窗口内仍不得重连');
  await sleep(45);
  assert.equal(connects, 3, '退避到期后重连，且这次成功');

  // 成功后退避重置：下一次请求立即使用现有连接，不再等待
  const fourth = client.request('D');
  fourth.promise.catch(() => {});
  await tick();
  assert.equal(connects, 3, '已有连接时不得重复建连');
  fourth.cancel();
  client.dispose();
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
