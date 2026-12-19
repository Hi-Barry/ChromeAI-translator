/**
 * 演示录制用最小 CDP 工具（零 npm 依赖，Node ≥ 22 自带 fetch / WebSocket）
 *
 * 只覆盖 demo 录制需要的能力：启动 Chrome、装载扩展、会话截图、真实输入事件。
 * 与 scripts/e2e/smoke.mjs 的 CDP 客户端思路一致，但独立成模块，避免改动测试入口。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function findChrome() {
  const local = process.env.LOCALAPPDATA;
  const candidates = [
    process.env.CHROME_PATH,
    local && path.join(local, 'Google/Chrome/Application/chrome.exe'),
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* 不可访问的候选路径直接跳过 */
    }
  }
  return null;
}

export class CdpConnection {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.pending = new Map();
    this.listeners = new Set();
    this.seq = 0;
    this.ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message || 'CDP error'} (${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      for (const listener of this.listeners) {
        try {
          listener(msg);
        } catch {
          /* 事件监听异常不应打断录制 */
        }
      }
    });
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* 已断开 */
    }
  }
}

export async function waitForCdp(port, timeoutMs = 20000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return (await res.json()).webSocketDebuggerUrl;
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  throw new Error(`CDP 在 ${timeoutMs}ms 内未就绪（端口 ${port}）`);
}

export async function launchChrome({ chromePath, port, headless = true }) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-demo-profile-'));
  const args = [
    ...(headless ? ['--headless=new'] : []),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--force-color-profile=srgb',
    '--window-size=1440,1000',
    'about:blank',
  ];
  const proc = spawn(chromePath, args, { stdio: 'ignore' });
  proc.on('exit', () => {
    /* Browser.close 会正常退出；这里只兜底 */
  });
  let wsUrl;
  try {
    wsUrl = await waitForCdp(port);
  } catch (err) {
    try {
      proc.kill();
    } catch {
      /* 已退出 */
    }
    throw err;
  }
  const cdp = new CdpConnection(wsUrl);
  await cdp.ready;
  return {
    cdp,
    proc,
    profileDir,
    async close() {
      try {
        await cdp.send('Browser.close');
      } catch {
        /* 可能已经关闭 */
      }
      cdp.close();
      await sleep(300);
      try {
        proc.kill();
      } catch {
        /* 已退出 */
      }
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
      } catch {
        /* 临时目录清理失败不影响结果 */
      }
    },
  };
}

export class PageSession {
  constructor(cdp, targetId, sessionId) {
    this.cdp = cdp;
    this.targetId = targetId;
    this.sessionId = sessionId;
  }

  static async create(cdp, url = 'about:blank') {
    const target = await cdp.send('Target.createTarget', { url });
    const targetId = target.targetId;
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const session = new PageSession(cdp, targetId, attached.sessionId);
    await cdp.send('Page.enable', {}, session.sessionId);
    await cdp.send('Runtime.enable', {}, session.sessionId);
    return session;
  }

  async setViewport(width, height, deviceScaleFactor = 1.5) {
    await this.cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor,
      mobile: false,
    }, this.sessionId);
  }

  async navigate(url, { waitMs = 300 } = {}) {
    await this.cdp.send('Page.navigate', { url }, this.sessionId);
    await this.waitFor(`document.readyState === 'complete'`, 15000);
    if (waitMs) await sleep(waitMs);
  }

  async activate() {
    await this.cdp.send('Target.activateTarget', { targetId: this.targetId });
  }

  async eval(expression, { awaitPromise = true, returnByValue = true, contextId } = {}) {
    const res = await this.cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue,
      userGesture: true,
      ...(contextId ? { contextId } : {}),
    }, this.sessionId);
    if (res.exceptionDetails) {
      const description = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluate failed';
      throw new Error(`页面求值异常: ${description.slice(0, 500)}`);
    }
    return res.result?.value;
  }

  async waitFor(expression, timeoutMs = 10000, interval = 60) {
    const startedAt = Date.now();
    let lastError = null;
    while (Date.now() - startedAt < timeoutMs) {
      try {
        if (await this.eval(expression)) return true;
      } catch (err) {
        lastError = err;
      }
      await sleep(interval);
    }
    throw new Error(`等待页面条件超时（${timeoutMs}ms）: ${expression}${lastError ? ` (${lastError.message})` : ''}`);
  }

  async screenshot({ format = 'jpeg', quality = 92 } = {}) {
    const res = await this.cdp.send('Page.captureScreenshot', {
      format,
      ...(format === 'jpeg' ? { quality } : {}),
      fromSurface: true,
      captureBeyondViewport: false,
    }, this.sessionId);
    return Buffer.from(res.data, 'base64');
  }

  async rect(selector) {
    const raw = await this.eval(`(function(){
      var el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'null';
      var r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height });
    })()`);
    return JSON.parse(raw || 'null');
  }

  async close() {
    try {
      await this.cdp.send('Target.closeTarget', { targetId: this.targetId });
    } catch {
      /* 已关闭 */
    }
  }
}

export async function connectToTarget(cdp, targetId) {
  const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new PageSession(cdp, targetId, attached.sessionId);
  await cdp.send('Page.enable', {}, page.sessionId);
  await cdp.send('Runtime.enable', {}, page.sessionId);
  return page;
}

/** 找到类型与 URL 片段匹配的 target（用于 service worker / side panel 等） */
export async function findTarget(cdp, predicate) {
  const targets = await cdp.send('Target.getTargets');
  return (targets.targetInfos || []).find(predicate) || null;
}
