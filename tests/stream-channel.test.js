/**
 * 长连接通道模块测试 — 请求标识（requestId）与请求生命周期绑定
 *
 * 接缝：注入 fake Port（与 chrome.runtime.Port 同形状）与注入的 translate 实现，
 * 只断言外部可观察行为——发出/收到的消息、回调次序、Promise 成败，不碰内部状态。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { StreamChannel } = require('../stream-channel.js');

const tick = () => new Promise((resolve) => setImmediate(resolve));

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
