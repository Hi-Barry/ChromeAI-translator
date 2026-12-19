#!/usr/bin/env node
/**
 * README 演示素材自动录制器
 *
 * 用法：
 *   node scripts/demo/record.mjs                 # 录制全部场景（真实 Chrome + 扩展 + 本地 mock）
 *   node scripts/demo/record.mjs region selection fullpage pdf   # 只重录指定场景
 *
 * 产物：scripts/demo/.capture/<take>/frames/*.jpg + meta.json（临时、已 gitignore）
 * 后期合成：python scripts/demo/compose.py（输出 docs/assets/demos/*.gif）
 *
 * 依赖：Node ≥ 22、本机 Chrome、Python + Pillow（仅合成阶段）。零 npm 依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome, findChrome, PageSession, sleep } from './lib/cdp.mjs';
import { startDemoServer, DEMO } from './lib/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const CAPTURE_ROOT = path.join(__dirname, '.capture');
const FIXTURE_PORT = Number(process.env.DEMO_PORT || 8981);
const CDP_PORT = Number(process.env.DEMO_CDP_PORT || 9448);
const VIEWPORT = { width: 1280, height: 800 };
const VIEWPORT_SP = { width: 430, height: 760 };
// 设备像素比保持 1：Chrome 在 screenshot 在途时会把 Input 坐标按 DPR 换算（见 Mutex 注释），
// 1.5 倍下发送坐标会落到 2/3 位置；若串行化又会让每次输入等一张截图，交互时长被拖慢 3 倍。
// 录制直接按 1280×800 CSS 像素取景，合成时仍按 928px 宽输出，清晰度足够（GIF 只有 256 色）。
const DPR = 1;
const FPS = 15;

const easeInOutCubic = (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);

/** 串行化「截图」与「输入事件」：Chrome 在 Page.captureScreenshot 在途时会把
 *  Input.dispatchMouseEvent 的坐标按 DPR 重新缩放（headless + deviceScaleFactor>1
 *  实测：发送 100,150 被页面收到 66,100），必须互斥，否则点击会落在错误位置。 */
class Mutex {
  constructor() {
    this.tail = Promise.resolve();
  }
  run(task) {
    const result = this.tail.then(task, task);
    this.tail = result.then(
      () => {},
      () => {}
    );
    return result;
  }
}

class Take {
  constructor({ name, page, notes = {} }) {
    this.name = name;
    this.page = page;
    this.notes = notes;
    this.dir = path.join(CAPTURE_ROOT, name);
    this.framesDir = path.join(this.dir, 'frames');
    this.frames = [];
    this.events = [];
    this.errors = [];
    this.initialCursor = null;
    this.t0 = 0;
    this.duration = 0;
    this.running = false;
    this.loopPromise = null;
    this.mutex = new Mutex();
  }

  mark(type, data = {}) {
    if (!this.t0) return;
    this.events.push({ type, t: Math.max(0, (Date.now() - this.t0) / 1000), ...data });
  }

  cue(kind, data = {}) {
    this.mark(`cue:${kind}`, data);
  }

  setInitialCursor(x, y) {
    this.initialCursor = { x, y };
    this.mark('cursor', { x, y });
  }

  async start() {
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.framesDir, { recursive: true });
    this.t0 = Date.now();
    this.running = true;
    this.loopPromise = this.captureLoop();
  }

  async captureLoop() {
    const interval = Math.round(1000 / FPS);
    while (this.running) {
      const requestAt = Date.now();
      let buffer = null;
      try {
        buffer = await this.page.screenshot({ format: 'jpeg', quality: 95 });
      } catch (err) {
        if (this.running) this.errors.push(String(err.message || err).slice(0, 200));
      }
      if (buffer) {
        const file = `${String(this.frames.length).padStart(5, '0')}.jpg`;
        fs.writeFileSync(path.join(this.framesDir, file), buffer);
        this.frames.push({ f: `frames/${file}`, t: Math.round((requestAt - this.t0)) / 1000 });
      }
      const elapsed = Date.now() - requestAt;
      const wait = interval - elapsed;
      if (wait > 0) await sleep(wait);
    }
  }

  async end(extra = {}) {
    this.running = false;
    if (this.loopPromise) await this.loopPromise;
    this.duration = (Date.now() - this.t0) / 1000;
    // 最后一帧后再补一张收尾截图（保证停帧不是上一张）
    try {
      const buffer = await this.page.screenshot({ format: 'jpeg', quality: 95 });
      const file = `${String(this.frames.length).padStart(5, '0')}.jpg`;
      fs.writeFileSync(path.join(this.framesDir, file), buffer);
      this.frames.push({ f: `frames/${file}`, t: this.duration });
    } catch {
      /* 页面可能已关闭；已有帧仍可用 */
    }
    fs.writeFileSync(
      path.join(this.dir, 'meta.json'),
      JSON.stringify(
        {
          name: this.name,
          viewport: this.notes.viewport || VIEWPORT,
          dpr: DPR,
          fps: FPS,
          duration: this.duration,
          frames: this.frames,
          events: this.events,
          initialCursor: this.initialCursor,
          notes: this.notes,
          errors: this.errors,
          ...extra,
        },
        null,
        2
      )
    );
    this.mark = () => {};
    console.log(`[take] ${this.name}: ${this.duration.toFixed(2)}s, ${this.frames.length} frames, ${this.events.length} events${this.errors.length ? `, ${this.errors.length} capture errors` : ''}`);
  }
}

class Driver {
  constructor(page, take) {
    this.page = page;
    this.take = take;
    this.cursor = null;
  }

  async _mouse(type, x, y, extra = {}) {
    await this.page.cdp.send(
      'Input.dispatchMouseEvent',
      { type, x, y, button: 'none', buttons: 0, ...extra },
      this.page.sessionId
    );
  }

  setInitial(x, y) {
    this.cursor = { x, y };
    this.take.setInitialCursor(x, y);
  }

  async moveTo(x, y, { duration = 360, steps = 22, buttons = 0 } = {}) {
    if (!this.cursor) {
      this.cursor = { x, y };
      this.take.mark('cursor', { x, y });
    }
    const from = { ...this.cursor };
    for (let i = 1; i <= steps; i++) {
      const p = easeInOutCubic(i / steps);
      const nx = from.x + (x - from.x) * p;
      const ny = from.y + (y - from.y) * p;
      await this._mouse('mouseMoved', nx, ny, { buttons });
      this.take.mark('move', { x: nx, y: ny, buttons });
      await sleep(Math.max(4, Math.round(duration / steps)));
    }
    this.cursor = { x, y };
  }

  async press(x, y) {
    await this._mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1 });
    this.take.mark('down', { x, y });
    await sleep(70);
  }

  async release(x, y) {
    await this._mouse('mouseReleased', x, y, { button: 'left', buttons: 0, clickCount: 1 });
    this.take.mark('up', { x, y });
  }

  async click(x, y, { duration = 340, steps = 20, settle = 90 } = {}) {
    await this.moveTo(x, y, { duration, steps });
    await sleep(settle);
    await this.press(x, y);
    this.take.mark('click', { x, y });
    await this.release(x, y);
    await sleep(80);
  }

  async insertText(text) {
    await this.page.cdp.send('Input.insertText', { text }, this.page.sessionId);
    this.take.mark('type', {});
  }

  async drag(startX, startY, endX, endY, { approach = 320, duration = 600, steps = 26, press = true } = {}) {
    await this.moveTo(startX, startY, { duration: approach });
    await sleep(110);
    if (press) await this.press(startX, startY);
    for (let i = 1; i <= steps; i++) {
      const p = easeInOutCubic(i / steps);
      const nx = startX + (endX - startX) * p;
      const ny = startY + (endY - startY) * p;
      await this._mouse('mouseMoved', nx, ny, { button: 'left', buttons: 1 });
      this.take.mark('move', { x: nx, y: ny, buttons: 1 });
      await sleep(Math.max(4, Math.round(duration / steps)));
    }
    await sleep(80);
    await this.release(endX, endY);
    this.cursor = { x: endX, y: endY };
  }

  async wheel(deltaY, { x = 640, y = 420, steps = 18, gap = 28 } = {}) {
    for (let i = 0; i < steps; i++) {
      await this.page.cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseWheel', x, y, deltaX: 0, deltaY: deltaY / steps },
        this.page.sessionId
      );
      await sleep(gap);
    }
  }
}

const getRectExpr = (selector) => `(function(){
  var el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return 'null';
  var r = el.getBoundingClientRect();
  return JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height, right: r.right, bottom: r.bottom });
})()`;

async function getRect(page, selector) {
  return JSON.parse((await page.eval(getRectExpr(selector))) || 'null');
}

async function rectOfText(page, containerSelector, text) {
  return JSON.parse(
    (await page.eval(`(function(){
      var root = document.querySelector(${JSON.stringify(containerSelector)});
      if (!root) return 'null';
      var all = root.querySelectorAll('*');
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if ((el.textContent || '').trim() === ${JSON.stringify(text)}) {
          var r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height });
        }
      }
      var html = root.innerHTML;
      var idx = html.indexOf(${JSON.stringify(text)});
      if (idx === -1) return 'null';
      var r2 = root.getBoundingClientRect();
      return JSON.stringify({ x: r2.left, y: r2.top, w: r2.width, h: r2.height });
    })()`)) || 'null'
  );
}

async function waitForPopupDone(page, { expect = '', timeout = 9000 } = {}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeout) {
    const state = JSON.parse(
      (await page.eval(`(function(){
        var popup = document.getElementById('ai-translator-popup');
        if (!popup) return JSON.stringify({ exists: false });
        var textEl = popup.querySelector('.translated-text');
        return JSON.stringify({
          exists: true,
          text: textEl ? textEl.textContent : '',
          loading: !!popup.querySelector('.translator-loading'),
          cursor: !!popup.querySelector('.translator-cursor'),
          error: !!popup.querySelector('.translator-error'),
          hasErrorBar: !!popup.querySelector('.translator-errorbar:not([hidden])')
        });
      })()`)) || '{}'
    );
    if (state.exists && !state.loading && !state.cursor && !state.error && !state.hasErrorBar) {
      if (!expect || String(state.text).includes(expect)) {
        return { ok: true, text: state.text, ms: Date.now() - startedAt };
      }
    }
    await sleep(40);
  }
  return { ok: false, ms: Date.now() - startedAt };
}

async function waitPdfReady(page, timeout = 15000) {
  await page.waitFor(
    `(function(){
      var app = window.PDFViewerApplication;
      return !!(app && app.pdfDocument) &&
        document.querySelectorAll('.textLayer span').length > 0 &&
        !!document.querySelector('.ai-translate-fab');
    })()`,
    timeout,
    150
  );
}

async function fitPdfPage(page) {
  await page.eval(`(function(){
    var app = window.PDFViewerApplication;
    if (app && app.pdfViewer) app.pdfViewer.currentScaleValue = 'page-fit';
    return 'ok';
  })()`);
  await sleep(650);
}

async function triggerWatermarkToggle(helper) {
  return helper.eval(`new Promise(function(resolve){
    chrome.tabs.query({}, function(tabs){
      var t = tabs.find(function(x){ return String(x.url || '').indexOf('pdf-viewer.html') >= 0; });
      if (!t) return resolve('no-tab');
      chrome.runtime.sendMessage({ action: 'toggle-watermark', _targetTabId: t.id }, function(){ resolve('sent'); });
    });
  })`);
}

async function ensureFabulous(page) {
  await page.waitFor(`document.readyState === 'complete' && !!document.querySelector('.ai-translate-fab')`, 7000);
  await page.eval(`document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true`);
  await sleep(450);
}

async function openFabMenuAndPick(driver, page, label) {
  const fab = await getRect(page, '.ai-translate-fab');
  if (!fab) throw new Error('FAB 不存在');
  await driver.click(fab.x + fab.w / 2, fab.y + fab.h / 2, { duration: 420, steps: 26 });
  await page.waitFor(`!!document.querySelector('.ai-fab-menu')`, 1500);
  await sleep(160);
  const item = await rectOfText(page, '.ai-fab-menu', label);
  if (!item) throw new Error(`FAB 菜单里找不到「${label}」`);
  await driver.click(item.x + item.w / 2, item.y + item.h / 2, { duration: 300, steps: 18 });
}

function selRangeExpr(selector) {
  return `(function(){
    var el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'null';
    var range = document.createRange();
    range.selectNodeContents(el);
    var rects = Array.prototype.slice.call(range.getClientRects()).filter(function(r){ return r.width > 2 && r.height > 2; });
    if (!rects.length) return 'null';
    var first = rects[0], last = rects[rects.length - 1];
    return JSON.stringify({
      sx: first.left + 2, sy: first.top + first.height / 2,
      ex: last.right - 2, ey: last.top + last.height / 2,
      rect: (function(r){ return { x: r.left, y: r.top, w: r.width, h: r.height }; })(el.getBoundingClientRect())
    });
  })()`;
}

// ==================== 场景 ====================

const SCENES = {};

SCENES.selection = async ({ cdp, server }) => {
  const page = await PageSession.create(cdp);
  const take = new Take({
    name: 'selection',
    page,
    notes: { viewport: VIEWPORT, scene: 'selection', caption: '划词翻译' },
  });
  await page.setViewport(VIEWPORT.width, VIEWPORT.height, DPR);
  await page.navigate(`http://127.0.0.1:${FIXTURE_PORT}/article`, { waitMs: 900 });
  await page.activate();
  await ensureFabulous(page);
  await page.eval(`(function(){ var s = window.getSelection(); if (s) s.removeAllRanges(); return true; })()`);

  const driver = new Driver(page, take);
  take.setInitialCursor(1008, 538);
  await take.start();

  // ① 划选第一段：图标 → 弹窗 → 思考计时 → 流式译文
  const lead = JSON.parse(await page.eval(selRangeExpr('#lead')));
  take.cue('caption', { text: '在网页上拖选文字，翻译图标随即出现', icon: 'select' });
  await driver.moveTo(lead.sx - 22, lead.sy - 16, { duration: 360, steps: 20 });
  await sleep(100);
  await driver.drag(lead.sx, lead.sy, lead.ex, lead.ey, { approach: 280, duration: 680, steps: 28 });
  await page.waitFor(`!!document.querySelector('.ai-translator-selection-icon')`, 3000);
  await sleep(160);

  const icon = await getRect(page, '.ai-translator-selection-icon');
  const iconCx = icon.x + icon.w / 2;
  const iconCy = icon.y + icon.h / 2;
  take.cue('caption', { text: '点一下图标，译文在弹窗里流式生成', icon: 'tap' });
  await driver.click(iconCx, iconCy, { duration: 320, steps: 18 });
  await page.waitFor(`!!document.getElementById('ai-translator-popup')`, 2000);
  await sleep(160);

  const popup = await getRect(page, '#ai-translator-popup');
  const focusRect = {
    x: Math.max(0, popup.x - 96),
    y: Math.max(0, popup.y - 70),
    w: popup.w + 192,
    h: popup.h + 150,
  };
  take.cue('focus', { rect: focusRect, zoom: 1.5, duration: 620 });
  take.cue('hideCursor', { hidden: true });
  take.cue('caption', { text: '思考计时 + 流式输出，推理原文不渲染', icon: 'stream' });

  const done = await waitForPopupDone(page, { expect: '平静的界面', timeout: 10000 });
  await sleep(260);

  // ② 一键复制：不关弹窗
  take.cue('caption', { text: '一键复制译文，结果自动缓存', icon: 'copy' });
  take.cue('hideCursor', { hidden: false });
  const copyBtn = await getRect(page, '#translator-copy-btn');
  await driver.click(copyBtn.x + copyBtn.w / 2, copyBtn.y + copyBtn.h / 2, { duration: 380, steps: 22 });
  await page.waitFor(`!!document.querySelector('#translator-copy-btn.copied')`, 1500).catch(() => {});
  await sleep(480);

  // ③ 弹窗保持打开，继续划选第二段：自动原地更新，无需再点图标
  const calmRect = await getRect(page, '#calm');
  const uLeft = Math.max(0, Math.min(popup.x, calmRect.x) - 56);
  const uTop = Math.max(0, Math.min(popup.y, calmRect.y) - 40);
  const uRight = Math.min(VIEWPORT.width, Math.max(popup.right, calmRect.right) + 56);
  const uBottom = Math.min(VIEWPORT.height, Math.max(popup.bottom, calmRect.bottom) + 56);
  const fitZoom = Math.max(
    1.05,
    Math.min(1.42, Math.min(VIEWPORT.width / (uRight - uLeft), VIEWPORT.height / (uBottom - uTop)))
  );
  take.cue('caption', { text: '弹窗不关：继续划选下一段，译文原地更新', icon: 'update' });
  take.cue('focus', {
    rect: { x: uLeft, y: uTop, w: uRight - uLeft, h: uBottom - uTop },
    zoom: Math.round(fitZoom * 100) / 100,
    duration: 600,
  });
  await sleep(660);
  const calm = JSON.parse(await page.eval(selRangeExpr('#calm')));
  await driver.drag(calm.sx, calm.sy, calm.ex, calm.ey, { approach: 360, duration: 720, steps: 28 });
  await sleep(120);
  take.cue('hideCursor', { hidden: true });
  take.cue('caption', { text: '边读边划，无需重复点图标', icon: 'sparkle' });
  const done2 = await waitForPopupDone(page, { expect: '开启', timeout: 10000 });
  await sleep(850);
  await take.end({ popupRect: popup, done, done2, fitZoom });
  await page.close();
};

// 其余场景在下面陆续实现（本文件保持零 npm 依赖）

/**
 * 选区翻译：点右下角「译」→ 菜单里的「文本选区翻译」→ 悬停高亮区块 → 点击整块翻译。
 * 这是 README 顶部的主视觉；注意它和「划词翻译」（拖选文字弹弹窗）是两个入口。
 */
SCENES.region = async ({ cdp }) => {
  const page = await PageSession.create(cdp);
  const take = new Take({
    name: 'region',
    page,
    notes: { viewport: VIEWPORT, scene: 'region', caption: '选区翻译' },
  });
  await page.setViewport(VIEWPORT.width, VIEWPORT.height, DPR);
  await page.navigate(`http://127.0.0.1:${FIXTURE_PORT}/article`, { waitMs: 900 });
  await page.activate();
  await ensureFabulous(page);

  const driver = new Driver(page, take);
  take.setInitialCursor(1004, 548);
  await take.start();

  // ① 点页面右下角的「译」按钮，菜单里选「文本选区翻译」
  take.cue('caption', { text: '点页面右下角的「译」按钮', icon: 'tap' });
  const fab = await getRect(page, '.ai-translate-fab');
  const fabCx = fab.x + fab.w / 2;
  const fabCy = fab.y + fab.h / 2;
  await driver.click(fabCx, fabCy, { duration: 460, steps: 26 });
  await page.waitFor(`!!document.querySelector('.ai-fab-menu')`, 1500);
  await sleep(180);
  const menu = await getRect(page, '.ai-fab-menu');
  take.cue('focus', {
    rect: {
      x: Math.min(fab.x, menu.x) - 26,
      y: menu.y - 20,
      w: Math.max(fab.right, menu.right) - Math.min(fab.x, menu.x) + 52,
      h: fab.bottom - menu.y + 36,
    },
    zoom: 1.62,
    duration: 520,
  });
  take.cue('caption', { text: '菜单里选「文本选区翻译」', icon: 'select' });
  await sleep(650);
  const textItem = await rectOfText(page, '.ai-fab-menu', '文本选区翻译');
  await driver.click(textItem.x + textItem.w / 2, textItem.y + textItem.h / 2, { duration: 320, steps: 18 });
  await page.waitFor(`!!document.querySelector('.ai-picker-overlay')`, 2000);
  await sleep(540);

  // ② 鼠标悬停区块 → 整块高亮；点击后整块就地翻译
  const calm = await getRect(page, '#calm');
  take.cue('focus', {
    rect: { x: calm.x - 80, y: calm.y - 118, w: calm.w + 160, h: calm.h + 230 },
    zoom: 1.32,
    duration: 620,
  });
  take.cue('caption', { text: '选区翻译：鼠标悬停，整块高亮（不用拖选文字）', icon: 'select' });
  await driver.moveTo(calm.x + 150, calm.y + 30, { duration: 520, steps: 28 });
  await sleep(700);
  take.cue('caption', { text: '点一下高亮区块，整块内容就地翻译', icon: 'tap' });
  await sleep(650);
  await driver.press(calm.x + 150, calm.y + 30);
  take.mark('click', { x: calm.x + 150, y: calm.y + 30 });
  await driver.release(calm.x + 150, calm.y + 30);
  take.cue('hideCursor', { hidden: true });
  await page.waitFor(`document.querySelectorAll('.ai-translation').length > 0`, 4000);
  await sleep(240);
  const box = await getRect(page, '.ai-translation');
  take.cue('focus', {
    rect: { x: calm.x - 80, y: calm.y - 84, w: calm.w + 160, h: calm.h + (box ? box.h : 80) + 210 },
    zoom: 1.32,
    duration: 560,
  });
  take.cue('caption', { text: '译文就地插入，内联代码保持原样，其余页面不动' });
  await sleep(2300);
  await take.end({ translationBlocks: await page.eval(`document.querySelectorAll('.ai-translation').length`) });
  await page.close();
};

/**
 * 全文翻译：FAB 菜单里的「翻译整页」→ 整页逐块翻译 → 滚轮查看 → 右键（脚本代发）还原。
 */
SCENES.fullpage = async ({ cdp, helper }) => {
  const page = await PageSession.create(cdp);
  const take = new Take({
    name: 'fullpage',
    page,
    notes: { viewport: VIEWPORT, scene: 'fullpage', caption: '全文翻译' },
  });
  await page.setViewport(VIEWPORT.width, VIEWPORT.height, DPR);
  await page.navigate(`http://127.0.0.1:${FIXTURE_PORT}/article`, { waitMs: 900 });
  await page.activate();
  await ensureFabulous(page);

  const driver = new Driver(page, take);
  take.setInitialCursor(1008, 540);
  await take.start();

  // ① 点「译」按钮，菜单里选「翻译整页」
  take.cue('caption', { text: '点右下角「译」→ 菜单里选「翻译整页」', icon: 'tap' });
  const fab = await getRect(page, '.ai-translate-fab');
  const fabCx = fab.x + fab.w / 2;
  const fabCy = fab.y + fab.h / 2;
  await driver.click(fabCx, fabCy, { duration: 440, steps: 24 });
  await page.waitFor(`!!document.querySelector('.ai-fab-menu')`, 1500);
  await sleep(180);
  const menu = await getRect(page, '.ai-fab-menu');
  take.cue('focus', {
    rect: {
      x: Math.min(fab.x, menu.x) - 26,
      y: menu.y - 20,
      w: Math.max(fab.right, menu.right) - Math.min(fab.x, menu.x) + 52,
      h: fab.bottom - menu.y + 36,
    },
    zoom: 1.62,
    duration: 520,
  });
  await sleep(520);
  const allItem = await rectOfText(page, '.ai-fab-menu', '翻译整页');
  await driver.click(allItem.x + allItem.w / 2, allItem.y + allItem.h / 2, { duration: 280, steps: 16 });
  await sleep(500);

  // ② 整页逐块翻译：标题、正文、列表、页脚全部落位
  take.cue('focus', { rect: null, zoom: 1.0, duration: 560 });
  take.cue('caption', { text: '整页开始逐块翻译，译文陆续落位' });
  await page.waitFor(`document.querySelectorAll('.ai-translation').length >= 10`, 5000);
  await sleep(1000);
  take.cue('caption', { text: '标题、正文、列表、页脚一起变成目标语言' });
  await sleep(700);
  await driver.wheel(760, { steps: 24, gap: 26 });
  await sleep(700);
  // 整页翻译进度 toast 生命周期 5s，不随还原消失；先等它自然收起再还原，
  // 避免收尾画面出现「正在翻译整页」提示与已还原原文同框。
  await page.waitFor(`!document.getElementById('ai-translate-toast')`, 5500, 150).catch(() => {});
  await sleep(200);

  // ③ 还原（真实产品是右键菜单；原生菜单不进入网页截图，所以这里用消息代发）
  take.cue('caption', { text: '右键 → 还原整页翻译，原文立即恢复' });
  const beforeRevert = await page.eval(`document.querySelectorAll('.ai-translation').length`);
  await helper.eval(`new Promise(function(resolve){
    chrome.tabs.query({}, function(tabs){
      var t = tabs.find(function(x){ return String(x.url || '').indexOf('/article') >= 0; });
      if (!t) return resolve('no-tab');
      chrome.tabs.sendMessage(t.id, { action: 'revert-page-translate' }, function(){ resolve('sent'); });
    });
  })`);
  await page.waitFor(`document.querySelectorAll('.ai-translation').length === 0`, 3000);
  await sleep(1100);
  await take.end({ translationBlocksBeforeRevert: beforeRevert });
  await page.close();
};
SCENES.pdf = async ({ cdp, helper, extId }) => {
  const page = await PageSession.create(
    cdp,
    `chrome-extension://${extId}/pdf-viewer.html?file=${encodeURIComponent(`http://127.0.0.1:${FIXTURE_PORT}/watermark.pdf`)}`
  );
  await page.setViewport(VIEWPORT.width, VIEWPORT.height, DPR);
  await page.waitFor(`document.readyState === 'complete'`);
  await waitPdfReady(page);
  await fitPdfPage(page);
  await sleep(500);

  // Take 1：带水印的原始 PDF
  const before = new Take({
    name: 'pdf-watermark',
    page,
    notes: {
      viewport: VIEWPORT,
      scene: 'pdf-watermark',
      file: 'watermark.pdf',
      watermark: true,
      caption: 'PDF 去水印',
    },
  });
  await before.start();
  before.cue('caption', { text: 'PDF 在内置查看器中打开，保留原始排版' });
  await sleep(1750);
  await before.end();

  // 真实路径：background 收到右键菜单点击后向 PDF 标签页发送 toggle-watermark（这里由助手页代发）
  await triggerWatermarkToggle(helper);
  // 去水印会重载查看器文档；等重载真正开始再轮询，避免恰好在上下文切换瞬间
  // 发出的 Runtime.evaluate 卡住（表现为 15s 超时但没有 lastError）。
  await sleep(450);
  const watermarkReady = `(function(){
    var app = window.PDFViewerApplication;
    var s = window.__watermarkStats ? window.__watermarkStats() : null;
    return !!(app && app.pdfDocument && s && s.enabled && s.docHasWatermark &&
      s.maskedPages > 0 && document.querySelectorAll('.textLayer span').length > 0 &&
      document.querySelector('.ai-translate-fab'));
  })()`;
  try {
    await page.waitFor(watermarkReady, 2500, 150);
  } catch {
    // 已知边界：重载极快时 documentloaded 可能早于水印流水线挂钩而漏发
    // （真实产品时序问题，录制脚本做兜底）。流水线已装上但尚未开始识别时，
    // 补发一次 documentloaded 事件，让识别 + 遮罩流程跑完再继续录制。
    const state = JSON.parse(
      await page.eval(`JSON.stringify((function(){
        var app = window.PDFViewerApplication;
        var s = window.__watermarkStats ? window.__watermarkStats() : null;
        return { app: !!(app && app.eventBus), pipeline: !!(app && app.__wmPipeline), stats: s };
      })())`)
    );
    if (process.env.DEMO_DEBUG) console.log('[debug] watermark fallback', JSON.stringify(state));
    if (state.app && state.pipeline && state.stats && state.stats.enabled && state.stats.pagesScanned === 0) {
      await page.eval(`(function(){
        var app = window.PDFViewerApplication;
        app.eventBus.dispatch('documentloaded', { source: app });
        return true;
      })()`);
    }
    await page.waitFor(watermarkReady, 8000, 150);
  }
  await fitPdfPage(page);
  // 去水印后的页面已经是干净版式。翻译演示用同一版式的干净夹具（/spec.pdf）：
  // 去水印后的 watermarked 文档文本层里还留着 visibility:hidden 的水印 span，
  // 段落模型会把它们并进正文；演示片不暴露这条边界路径。
  await page.navigate(
    `chrome-extension://${extId}/pdf-viewer.html?file=${encodeURIComponent(`http://127.0.0.1:${FIXTURE_PORT}/spec.pdf`)}`,
    { waitMs: 400 }
  );
  await waitPdfReady(page);
  await fitPdfPage(page);
  await sleep(400);

  // Take 2：去水印后的干净 PDF → FAB「翻译本页」→ 浮层译文 → 点击浮层对照原文
  const clean = new Take({
    name: 'pdf-translate',
    page,
    notes: {
      viewport: VIEWPORT,
      scene: 'pdf-translate',
      file: 'spec.pdf',
      watermark: false,
      caption: 'PDF 翻译本页',
    },
  });
  const driver = new Driver(page, clean);
  clean.setInitialCursor(1030, 640);
  await clean.start();
  clean.cue('caption', { text: '右键 → PDF 去水印，浅色水印被干净移除' });
  await sleep(600);

  clean.cue('caption', { text: 'FAB → 翻译本页' });
  const fab = await getRect(page, '.ai-translate-fab');
  await driver.moveTo(fab.x + fab.w / 2, fab.y + fab.h / 2, { duration: 420, steps: 24 });
  await sleep(140);
  await driver.press(fab.x + fab.w / 2, fab.y + fab.h / 2);
  clean.mark('click', { x: fab.x + fab.w / 2, y: fab.y + fab.h / 2 });
  await driver.release(fab.x + fab.w / 2, fab.y + fab.h / 2);
  await page.waitFor(`!!document.querySelector('.ai-fab-menu')`, 1500);
  await sleep(170);
  const menuRect = await getRect(page, '.ai-fab-menu');
  clean.cue('focus', {
    rect: {
      x: Math.min(fab.x, menuRect.x) - 30,
      y: menuRect.y - 24,
      w: Math.max(fab.right, menuRect.right) - Math.min(fab.x, menuRect.x) + 60,
      h: fab.bottom - menuRect.y + 42,
    },
    zoom: 1.55,
    duration: 520,
  });
  const pdfItem = await rectOfText(page, '.ai-fab-menu', '翻译本页');
  await driver.click(pdfItem.x + pdfItem.w / 2, pdfItem.y + pdfItem.h / 2, { duration: 280, steps: 16 });
  await page.waitFor(`document.querySelectorAll('.ai-pdf-translation').length >= 4`, 5000);
  await sleep(500);
  const boxes = JSON.parse(
    (await page.eval(`(function(){
      var list = Array.from(document.querySelectorAll('.ai-pdf-translation')).map(function(b){
        var r = b.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      });
      if (!list.length) return 'null';
      var x0 = Math.min.apply(null, list.map(function(r){ return r.x; }));
      var y0 = Math.min.apply(null, list.map(function(r){ return r.y; }));
      var x1 = Math.max.apply(null, list.map(function(r){ return r.x + r.w; }));
      var y1 = Math.max.apply(null, list.map(function(r){ return r.y + r.h; }));
      return JSON.stringify({ x0: x0, y0: y0, x1: x1, y1: y1 });
    })()`)) || 'null'
  );
  if (boxes) {
    clean.cue('focus', {
      rect: {
        x: Math.max(0, boxes.x0 - 70),
        y: Math.max(34, boxes.y0 - 80),
        w: Math.min(1280, boxes.x1 + 70) - Math.max(0, boxes.x0 - 70),
        h: Math.min(800, boxes.y1 + 100) - Math.max(34, boxes.y0 - 80),
      },
      zoom: 1.34,
      duration: 640,
    });
  } else {
    clean.cue('focus', { rect: null, zoom: 1.0, duration: 560 });
  }
  clean.cue('caption', { text: '段落级译文浮层：贴段下方，不破坏原排版' });
  await sleep(1450);

  const overlayInfo = JSON.parse(
    (await page.eval(`(function(){
      var boxes = Array.from(document.querySelectorAll('.ai-pdf-translation'));
      var target = boxes.find(function(b){ return (b.textContent || '').indexOf('控制器在工作时') >= 0; }) || boxes[0];
      if (!target) return 'null';
      var r = target.getBoundingClientRect();
      return JSON.stringify({ x: r.left, y: r.top, w: r.width, h: r.height, text: (target.textContent || '').slice(0, 50) });
    })()`)) || 'null'
  );
  if (overlayInfo) {
    clean.cue('caption', { text: '点击译文浮层，可临时对照原文' });
    await driver.click(overlayInfo.x + overlayInfo.w / 2, overlayInfo.y + Math.min(30, overlayInfo.h / 2), {
      duration: 400,
      steps: 22,
    });
    await sleep(850);
    await driver.click(overlayInfo.x + overlayInfo.w / 2, overlayInfo.y + Math.min(30, overlayInfo.h / 2), {
      duration: 220,
      steps: 10,
    });
    await sleep(700);
  }
  await clean.end({ overlayRect: overlayInfo });
  await page.close();
};
SCENES.image = async ({ cdp }) => {
  const page = await PageSession.create(cdp);
  const take = new Take({
    name: 'image',
    page,
    notes: { viewport: VIEWPORT, scene: 'image-translate', caption: '图片 / 扫描件翻译' },
  });
  await page.setViewport(VIEWPORT.width, VIEWPORT.height, DPR);
  await page.navigate(`http://127.0.0.1:${FIXTURE_PORT}/scan`, { waitMs: 900 });
  await page.activate();
  await ensureFabulous(page);

  const driver = new Driver(page, take);
  take.setInitialCursor(1030, 640);
  await take.start();

  take.cue('caption', { text: 'FAB → 图片选区翻译' });
  const fab = await getRect(page, '.ai-translate-fab');
  await driver.moveTo(fab.x + fab.w / 2, fab.y + fab.h / 2, { duration: 430, steps: 26 });
  await sleep(140);
  await driver.press(fab.x + fab.w / 2, fab.y + fab.h / 2);
  take.mark('click', { x: fab.x + fab.w / 2, y: fab.y + fab.h / 2 });
  await driver.release(fab.x + fab.w / 2, fab.y + fab.h / 2);
  await page.waitFor(`!!document.querySelector('.ai-fab-menu')`, 1500);
  await sleep(170);
  const menuRect = await getRect(page, '.ai-fab-menu');
  take.cue('focus', {
    rect: {
      x: Math.min(fab.x, menuRect.x) - 26,
      y: menuRect.y - 20,
      w: Math.max(fab.right, menuRect.right) - Math.min(fab.x, menuRect.x) + 52,
      h: fab.bottom - menuRect.y + 36,
    },
    zoom: 1.6,
    duration: 500,
  });
  const item = await rectOfText(page, '.ai-fab-menu', '图片选区翻译');
  await driver.click(item.x + item.w / 2, item.y + item.h / 2, { duration: 300, steps: 18 });
  await page.waitFor(`!!document.querySelector('.ai-image-picker-overlay')`, 2000);
  await sleep(480);

  take.cue('focus', { rect: null, zoom: 1.0, duration: 460 });
  take.cue('caption', { text: '拖拽框选扫描件区域，松开即翻译' });
  await sleep(160);
  const paper = await getRect(page, '#scan-paper');
  const startX = paper.x + 18;
  const startY = paper.y + 18;
  const endX = paper.right - 18;
  const endY = paper.bottom - 22;
  await driver.drag(startX, startY, endX, endY, { approach: 420, duration: 780, steps: 30 });
  await page.waitFor(`!!document.getElementById('ai-translator-popup')`, 2500);
  await sleep(220);
  const popup = await getRect(page, '#ai-translator-popup');
  take.cue('focus', {
    rect: { x: popup.x - 90, y: popup.y - 70, w: popup.w + 180, h: popup.h + 140 },
    zoom: 1.48,
    duration: 620,
  });
  take.cue('hideCursor', { hidden: true });
  take.cue('caption', { text: 'OCR 识别 + 翻译，扫描件也能读' });
  await sleep(350);
  const done = await waitForPopupDone(page, { expect: '备忘录', timeout: 9000 });
  await sleep(1400);
  await take.end({ popupRect: popup, done });
  await page.close();
};
SCENES.sidepanel = async ({ cdp, extId }) => {
  // 侧栏演示的页面背景：单独截一张文章页静帧，合成时作为窗口底图
  const backdrop = await PageSession.create(cdp);
  await backdrop.setViewport(VIEWPORT.width, VIEWPORT.height, DPR);
  await backdrop.navigate(`http://127.0.0.1:${FIXTURE_PORT}/article`, { waitMs: 900 });
  await backdrop.waitFor(`!!document.querySelector('.ai-translate-fab')`, 7000);
  await sleep(400);
  fs.writeFileSync(path.join(CAPTURE_ROOT, 'backdrop-article.jpg'), await backdrop.screenshot({ format: 'jpeg', quality: 95 }));
  await backdrop.close();

  const page = await PageSession.create(cdp, `chrome-extension://${extId}/sidepanel.html`);
  const viewport = { width: 430, height: 700 };
  const take = new Take({
    name: 'sidepanel',
    page,
    notes: {
      viewport,
      scene: 'sidepanel',
      caption: '侧边栏翻译',
      backdrop: '../backdrop-article.jpg',
    },
  });
  await page.setViewport(viewport.width, viewport.height, DPR);
  await page.navigate(`chrome-extension://${extId}/sidepanel.html`, { waitMs: 800 });
  await page.waitFor(
    `!!document.getElementById('inputText') && !!document.getElementById('btnTranslate') &&
      !document.getElementById('engineIndicator').hidden`,
    5000
  );
  await page.eval(`(function(){ try { localStorage.removeItem('sidepanel_history'); } catch (e) {} return 'ok'; })()`);
  await sleep(300);

  const driver = new Driver(page, take);
  take.setInitialCursor(300, 150);
  await take.start();

  const input = await getRect(page, '#inputText');
  take.cue('caption', { text: '侧边栏：输入或粘贴要翻译的文本' });
  await driver.click(input.x + 80, input.y + 28, { duration: 300, steps: 16 });
  await driver.insertText(DEMO.sidepanel.source);
  await sleep(320);

  const btn = await getRect(page, '#btnTranslate');
  take.cue('caption', { text: '流式输出：结果区逐段长出来' });
  await driver.click(btn.x + btn.w / 2, btn.y + btn.h / 2, { duration: 300, steps: 16 });
  await page.waitFor(
    `document.getElementById('resultText').textContent.length > 0 &&
      !document.getElementById('resultArea').hidden`,
    4000
  );
  await page.waitFor(
    `document.getElementById('resultText').textContent.indexOf('从容的工具') >= 0 &&
      !document.getElementById('resultArea').classList.contains('sp-result-streaming')`,
    9000
  );
  await sleep(450);

  const result = await getRect(page, '#resultArea');
  take.cue('focus', {
    rect: { x: Math.max(0, result.x - 30), y: result.y - 30, w: result.w + 60, h: result.h + 120 },
    zoom: 1.18,
    duration: 520,
  });
  take.cue('caption', { text: '翻译历史自动保存' });
  await sleep(700);
  const historyBtn = await getRect(page, '#btnShowHistory');
  await driver.click(historyBtn.x + historyBtn.w / 2, historyBtn.y + historyBtn.h / 2, {
    duration: 300,
    steps: 16,
  });
  await page.waitFor(`!document.getElementById('viewHistory').hidden`, 2500);
  await sleep(650);
  take.cue('caption', { text: '历史按天分组，点击条目回填译文' });
  const item = await getRect(page, '.sp-history-item');
  if (item) {
    await driver.click(item.x + item.w / 2, item.y + item.h / 2, { duration: 300, steps: 16 });
    await page.waitFor(
      `!document.getElementById('viewMain').hidden && document.getElementById('resultText').textContent.indexOf('从容的工具') >= 0`,
      2500
    );
    await sleep(800);
  }
  await take.end({ historyItemFound: !!item });
  await page.close();
};
SCENES.options = async ({ cdp, extId }) => {
  const page = await PageSession.create(cdp, `chrome-extension://${extId}/options.html`);
  const take = new Take({
    name: 'options',
    page,
    notes: { viewport: VIEWPORT, scene: 'options', caption: '设置与双引擎' },
  });
  await page.setViewport(VIEWPORT.width, VIEWPORT.height, DPR);
  await page.navigate(`chrome-extension://${extId}/options.html`, { waitMs: 900 });
  await page.waitFor(`!!document.querySelector('.candy-tabs') && document.querySelectorAll('.candy-tab').length >= 5`, 5000);
  await sleep(500);

  const driver = new Driver(page, take);
  take.setInitialCursor(640, 660);
  await take.start();

  take.cue('caption', { text: '双引擎：Chrome 本地离线 AI / 任意 OpenAI 兼容模型' });
  const remoteCard = await getRect(page, '#modeCardRemote');
  take.cue('focus', {
    rect: { x: remoteCard.x - 110, y: remoteCard.y - 40, w: remoteCard.w * 2 + 220, h: remoteCard.h + 120 },
    zoom: 1.22,
    duration: 520,
  });
  await driver.moveTo(remoteCard.x - 70, remoteCard.y + remoteCard.h / 2, { duration: 380, steps: 20 });
  await driver.moveTo(remoteCard.x + remoteCard.w / 2, remoteCard.y + remoteCard.h / 2, { duration: 320, steps: 18 });
  await sleep(650);

  take.cue('focus', { rect: null, zoom: 1.0, duration: 480 });
  await sleep(160);
  const uiTab = await getRect(page, '.candy-tab[data-tab="ui"]');
  await driver.click(uiTab.x + uiTab.w / 2, uiTab.y + uiTab.h / 2, { duration: 300, steps: 16 });
  await page.waitFor(`document.querySelector('.candy-pane[data-pane="ui"]').classList.contains('is-on')`, 2000);
  await sleep(450);
  take.cue('caption', { text: '软糖 / 玻璃双主题，界面与行为开关集中配置' });
  const candyCard = await getRect(page, '#themeCardCandy');
  take.cue('focus', {
    rect: { x: candyCard.x - 80, y: candyCard.y - 60, w: candyCard.w * 2 + 160, h: candyCard.h + 130 },
    zoom: 1.22,
    duration: 520,
  });
  await driver.moveTo(candyCard.x + 60, candyCard.y + candyCard.h / 2, { duration: 320, steps: 18 });
  await sleep(700);

  take.cue('focus', { rect: null, zoom: 1.0, duration: 460 });
  await sleep(180);
  await driver.wheel(430, { steps: 18, gap: 26 });
  await sleep(420);
  const streamBox = await getRect(page, '#streamOutput');
  take.cue('focus', {
    rect: { x: 170, y: streamBox.y - 130, w: 860, h: 330 },
    zoom: 1.35,
    duration: 520,
  });
  take.cue('caption', { text: '流式输出 · 预翻译：可关闭的逃生门与隐私说明' });
  await driver.moveTo(streamBox.x + 40, streamBox.y + streamBox.h / 2, { duration: 320, steps: 18 });
  await sleep(350);
  await driver.click(streamBox.x + streamBox.w / 2, streamBox.y + streamBox.h / 2, { duration: 260, steps: 14 });
  await page.waitFor(`document.getElementById('streamOutput').checked === false`, 1200);
  await sleep(500);
  await driver.click(streamBox.x + streamBox.w / 2, streamBox.y + streamBox.h / 2, { duration: 220, steps: 12 });
  await page.waitFor(`document.getElementById('streamOutput').checked === true`, 1200);
  await sleep(650);
  await take.end();
  await page.close();
};

// ==================== 入口 ====================

async function clearCaches(helper) {
  await helper.eval(`(async function(){
    await chrome.storage.local.remove(['translation_cache_v1', 'popupPos']);
    return 'ok';
  })()`);
  await sleep(180);
}

async function configureExtension(helper, extId) {
  const config = {
    translationMode: 'remote',
    apiKey: 'sk-demo-key',
    apiBaseUrl: `http://127.0.0.1:${FIXTURE_PORT}/v1`,
    model: 'deepseek-flash',
    customModel: '',
    disableThinking: false,
    targetLanguage: 'zh-CN',
    systemPrompt:
      '你是一个专业的翻译助手。请将用户提供的文本翻译成目标语言，只返回翻译结果，保留原文的段落结构和换行，不要添加解释或其他内容。必须翻译全部文本内容，包括单词、短语和列表项，不要原样照搬（专有名词除外）。',
    imageApiKey: 'sk-demo-key',
    imageApiBaseUrl: `http://127.0.0.1:${FIXTURE_PORT}/v1`,
    imageModel: 'deepseek-flash',
    imageCustomModel: '',
    imageSystemPrompt: '你是一个专业的 OCR + 翻译助手。请识别图片中的所有文字，将其翻译成目标语言，只返回译文，保留原文的段落结构。',
    showPageTranslateFab: true,
    autoInterceptPdf: true,
    streamOutput: true,
    prefetchTranslation: true,
    uiTheme: 'candy',
    fontSize: 14,
    popupWidth: 372,
    popupHeight: 0,
    popupBorderColor: '#FFE3D3',
    popupBorderWidth: 2,
    debugLog: false,
    historyLimit: 300,
  };
  await helper.eval(`(async function(){
    await chrome.storage.sync.set(${JSON.stringify(config)});
    await chrome.storage.local.remove(['translation_cache_v1', 'popupPos']);
    try { localStorage.removeItem('sidepanel_history'); } catch (e) {}
    return 'ok';
  })()`);
  await sleep(600);
  void extId;
}

async function main() {
  const requested = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const sceneNames = requested.length ? requested : Object.keys(SCENES);
  for (const name of sceneNames) {
    if (!SCENES[name]) {
      console.error(`未知场景：${name}（可用：${Object.keys(SCENES).join(', ')}）`);
      process.exit(2);
    }
  }
  const chromePath = findChrome();
  if (!chromePath) {
    console.error('未找到 Chrome，可设置 CHROME_PATH');
    process.exit(2);
  }
  fs.mkdirSync(CAPTURE_ROOT, { recursive: true });
  fs.rmSync(path.join(CAPTURE_ROOT, 'unmatched.txt'), { force: true });

  const server = await startDemoServer({ port: FIXTURE_PORT });
  const browser = await launchChrome({ chromePath, port: CDP_PORT });
  const { cdp } = browser;
  const ctx = { cdp, server, extId: null, helper: null };
  const writeReport = (extra = {}) => {
    const requests = server.state.requests;
    const summary = {
      chrome: path.basename(chromePath),
      scenes: sceneNames,
      requests: requests.length,
      unmatched: server.state.unmatched.length,
      requestKinds: requests.reduce((acc, r) => {
        const key = `${r.kind}:${r.stream ? 'stream' : 'json'}${r.rule ? `:${r.rule}` : ''}`;
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      }, {}),
      requestTimings: requests.map((r) => ({
        rule: r.rule || null,
        kind: r.kind,
        sse: r.sse === true,
        startMs: r.at - (requests[0]?.at || r.at),
        durationMs: r.finishedAt ? r.finishedAt - r.at : null,
      })),
      ...extra,
    };
    fs.writeFileSync(path.join(CAPTURE_ROOT, 'record-report.json'), JSON.stringify(summary, null, 2));
    return summary;
  };
  try {
    const loaded = await cdp.send('Extensions.loadUnpacked', { path: ROOT });
    ctx.extId = loaded.id;
    const helper = await PageSession.create(cdp, `chrome-extension://${ctx.extId}/options.html`);
    ctx.helper = helper;
    await helper.setViewport(1100, 800, 1);
    await helper.waitFor(`document.readyState === 'complete'`);
    await configureExtension(helper, ctx.extId);

    for (const name of sceneNames) {
      console.log(`[scene] ${name} ...`);
      server.state.streamRules =
        name === 'selection' ? ['lead', 'calm', 'calm-no-code'] : name === 'sidepanel' ? ['sidepanel'] : [];
      await clearCaches(helper);
      await SCENES[name](ctx);
      await sleep(650);
    }
    const summary = writeReport();
    const { requestTimings, ...brief } = summary;
    console.log('[done]', JSON.stringify(brief));
    if (server.state.unmatched.length) {
      console.warn(`[warn] ${server.state.unmatched.length} 个未匹配译文（详见 scripts/demo/.capture/unmatched.txt）`);
    }
  } catch (err) {
    try {
      writeReport({ error: String(err && err.message ? err.message : err).slice(0, 300) });
    } catch {
      /* 报告写失败不掩盖原始错误 */
    }
    throw err;
  } finally {
    if (ctx.helper) await ctx.helper.close();
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error('录制失败：', err.stack || err);
  process.exit(1);
});
