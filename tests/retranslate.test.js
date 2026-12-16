/**
 * 重新翻译按钮回归守卫
 *
 * 「重新翻译」的核心语义是拿到一个新结果：
 * - 弹窗侧必须绕过本地缓存直接请求，并把新译文覆盖写回缓存；
 *   若误走 translateWithCache，缓存命中只会原样返回旧译文，按钮形同虚设。
 * - 图片翻译弹窗没有保留原图，无法原地重试，按钮必须隐藏。
 * - 侧边栏后台无缓存，直接重发消息即可。
 * 这些契约无法用纯逻辑单测捕获，用源码级守卫固定。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

function readSource(file) {
  return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

/** 截取从 anchor 起到 endMarker 前的函数体 */
function functionBody(src, anchor, endMarker) {
  const start = src.indexOf(anchor);
  assert.ok(start >= 0, `源码缺少 ${anchor}`);
  const end = src.indexOf(endMarker, start);
  return src.slice(start, end > 0 ? end : undefined);
}

test('弹窗必须提供重新翻译按钮并绑定 retranslateCurrent', () => {
  const src = readSource('content.js');
  assert.ok(src.includes('id="translator-retry-btn"'), '弹窗模板缺少重新翻译按钮');
  assert.ok(src.includes('aria-label="重新翻译"'), '重新翻译按钮必须带可读名称');
  assert.ok(src.includes('function retranslateCurrent'), '缺少 retranslateCurrent 函数');
  const anchor = src.indexOf("retryBtnEl.addEventListener('click'");
  assert.ok(anchor >= 0, '重新翻译按钮必须绑定点击事件');
  assert.ok(src.slice(anchor, anchor + 200).includes('retranslateCurrent'), '点击必须调用 retranslateCurrent');
});

test('重新翻译必须绕过缓存并把新译文覆盖写回', () => {
  const src = readSource('content.js');
  const body = functionBody(src, 'function retranslateCurrent', '// ==================== 弹窗固定');
  // 走 withCache 意味着缓存命中时原样返回旧译文
  assert.ok(!body.includes('translateWithCache'), '重试路径不得经过 translateWithCache（缓存命中只会返回旧译文）');
  assert.ok(body.includes('requestTranslationStream(selectedText'), '必须直接重新请求（流式通道，失败才降级一次性通道）');
  assert.ok(body.includes('popupCache.setCache(selectedText'), '新译文必须覆盖写回缓存');
  // 代际推进：上一轮请求/迟到结果不能改写本轮
  assert.ok(body.includes('popupGeneration.begin()'), '重试必须推进请求代际');
});

test('图片翻译弹窗必须隐藏重新翻译按钮，文本路径恢复可见', () => {
  const src = readSource('content.js');
  // 创建时按 🖼️ 标签隐藏
  const createBody = functionBody(src, 'function createTranslatorPopup', 'async function requestTranslation');
  assert.ok(createBody.includes('retryBtn.hidden = isImageLabel'), '图片翻译弹窗必须隐藏重新翻译按钮');
  // 弹窗原地复用切回文本路径时要恢复
  const reuseBody = functionBody(src, 'function reusePopupForNewTranslation', '// ==================== 文本选择处理');
  assert.ok(reuseBody.includes('retryBtn.hidden = false'), '文本路径必须恢复重新翻译按钮');
});

test('重新翻译按钮的隐藏必须真的生效（display 类会压过 UA 的 [hidden]）', () => {
  const css = readSource('translator-popup.css');
  assert.match(css, /\.ai-translator-popup \.translator-icon-btn\[hidden\]\s*\{[^}]*display:\s*none/, '图标按钮必须有 [hidden] 覆盖规则');
});

test('侧边栏重新翻译按钮接线完整', () => {
  const html = readSource('sidepanel.html');
  assert.ok(html.includes('id="btnRetranslate"'), 'sidepanel.html 缺少重新翻译按钮');
  const js = readSource('sidepanel.js');
  assert.ok(js.includes('btnRetranslate: document.getElementById'), 'dom 必须引用按钮');
  assert.ok(js.includes('function doRetranslate'), '缺少 doRetranslate');
  assert.ok(js.includes("dom.btnRetranslate.addEventListener('click', doRetranslate)"), '按钮必须绑定 doRetranslate');
  // 成功路径统一入口会记录可重试原文并启用按钮
  assert.ok(js.includes('applyTranslationResult'), '成功路径必须经 applyTranslationResult 统一处理');
  const clearBody = functionBody(js, 'function doClear', '// ==================== 快捷键');
  assert.ok(clearBody.includes("_lastSource = ''"), '清除必须同时清掉可重试原文');
});
