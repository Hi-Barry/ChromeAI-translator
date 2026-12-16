/**
 * 预取接线守卫（spec #72 / ticket #77）
 *
 * 纯逻辑规则由 tests/prefetch-policy.test.js 覆盖；这里固定「接线」——
 * 新增 storage 配置项的五处同步、图标出现即预取、取消句柄、失败静默、
 * 用户请求优先通道，以及共享模块在 manifest / pdf-viewer.html 的加载顺序。
 *
 * 行为证据由 scripts/e2e/smoke.mjs 在真实 Chrome 里给（预取 + 点击 = 1 次请求）。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const readManifest = () => JSON.parse(read('manifest.json'));

/** 用花括号配平截出某个顶层 function 的函数体（大括号只出现在代码里时可靠） */
function extractBody(src, name) {
  const start = src.indexOf('function ' + name);
  assert.notStrictEqual(start, -1, `缺少函数 ${name}()`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  throw new Error(`函数 ${name}() 花括号不配平`);
}

// ==================== 配置项五处同步 ====================

test('config.js：prefetchTranslation 默认开启', () => {
  const { DEFAULT_CONFIG } = require('../config.js');
  assert.strictEqual(DEFAULT_CONFIG.prefetchTranslation, true);
});

test('options.html：预翻译复选框 + 内联隐私说明 + 本地模式说明', () => {
  const html = read('options.html');
  assert.match(html, /<input[^>]+type="checkbox"[^>]+id="prefetchTranslation"/, '缺少预翻译勾选框');
  assert.match(html, /预翻译/, '勾选框需要可读文案');
  assert.match(html, /未点击的短文本发送到翻译 API/, '必须内联说明会把未点击的短文本发给 API');
  assert.match(html, /只存在内存|只存内存/, '必须内联说明预取结果只存在内存');
  assert.match(html, /本地模式暂不支持预取/, '本地模式下必须说明原因');
  assert.match(html, /id="prefetchLocalHint"[^>]*hidden/, '本地模式说明默认隐藏，仅在本地模式显示');
});

test('options.js：读取 / 回填 / 保存 / 重置都包含 prefetchTranslation', () => {
  const js = read('options.js');
  assert.match(js, /prefetchTranslation:\s*document\.getElementById\('prefetchTranslation'\)/, 'dom 未引用勾选框');
  assert.match(js, /applyChecked\(dom\.prefetchTranslation/, 'renderConfig 未回填勾选状态');
  assert.match(js, /prefetchTranslation:\s*dom\.prefetchTranslation\.checked/, 'saveSettings 未写入 prefetchTranslation');
  // 重置走 chrome.storage.sync.set(DEFAULT_CONFIG)，默认值来自 config.js（无需另列）
  assert.match(js, /chrome\.storage\.sync\.set\(DEFAULT_CONFIG\)/, '重置必须写回 DEFAULT_CONFIG');
});

test('options.js：本地模式下置灰并显示原因，切回远程恢复', () => {
  const js = read('options.js');
  assert.match(js, /function updatePrefetchAvailability/, '缺少可用性刷新函数');
  assert.match(js, /dom\.prefetchTranslation\.disabled\s*=/, '本地模式下必须禁用复选框');
  assert.match(js, /dom\.prefetchLocalHint\.hidden\s*=/, '必须按模式显示/隐藏原因说明');
  assert.match(js, /dom\.modeLocal\.addEventListener\('change'[\s\S]{0,320}updatePrefetchAvailability\(\)/,
    '切换翻译模式时必须刷新可用性');
  assert.match(js, /dom\.modeRemote\.addEventListener\('change'[\s\S]{0,320}updatePrefetchAvailability\(\)/,
    '切换翻译模式时必须刷新可用性');
});

test('content.js：loadUIConfig 读取 + 变更监听同步 prefetchTranslation', () => {
  const content = read('content.js');
  assert.match(content, /prefetchTranslation:\s*DEFAULT_CONFIG\.prefetchTranslation/, 'loadUIConfig 未读取默认值');
  assert.match(content, /changes\.prefetchTranslation/, '未监听 prefetchTranslation 变更');
  assert.match(content, /userConfig\.prefetchTranslation\s*=/, '变更后未更新本地配置');
});

// ==================== 触发点：图标出现即预取 ====================

test('content.js：选区图标出现即发起预取（用户不点也发）', () => {
  const content = read('content.js');
  const iconBody = extractBody(content, 'createSelectionIcon');
  assert.match(iconBody, /startSelectionPrefetch\(text\)/, 'createSelectionIcon 必须在图标出现时发起预取');
});

test('content.js：预取门控 = 开关 + 实际生效模式 + 码点门槛', () => {
  const content = read('content.js');
  const body = extractBody(content, 'startSelectionPrefetch');
  assert.match(body, /PrefetchPolicy\.decide\(/, '必须走策略模块的唯一门控入口');
  assert.match(body, /enabled:\s*userConfig\.prefetchTranslation\s*!==\s*false/, '必须按开关门控');
  assert.match(body, /mode:\s*currentEffectiveMode\(\)/, '必须按实际生效模式门控（不是用户偏好模式）');
});

test('content.js：预取走 memoryOnly 通道（只进内存、不落盘）', () => {
  const content = read('content.js');
  const body = extractBody(content, 'startSelectionPrefetch');
  assert.match(body, /memoryOnly:\s*true/, '预取结果只能进内存缓存');
  assert.match(body, /popupCache\.withCache\(/, '预取必须经缓存上下文（与真实点击共享在途去重）');
});

test('content.js：预取持有可取消句柄（新的选中 / 图标消失 / 弹窗关闭都真中止）', () => {
  const content = read('content.js');
  const body = extractBody(content, 'startSelectionPrefetch');
  assert.match(body, /streamClient\.request\(/, '预取必须用长连接 request() 才能拿到 cancel 句柄');
  assert.match(body, /\.cancel\(\)/, '必须调用 cancel() 真中止');

  const removeBody = extractBody(content, 'removeSelectionIcon');
  assert.match(removeBody, /cancelActivePrefetch\(\)/, '图标消失/超时必须取消预取');

  const closeBody = extractBody(content, 'closeExistingPopup');
  assert.match(closeBody, /removeSelectionIcon\(\)/, '弹窗关闭必须连带取消预取');
});

test('content.js：点击消费预取（先提优先级，且不得把在途请求取消掉）', () => {
  const content = read('content.js');
  const body = extractBody(content, 'triggerTranslationFromIcon');
  assert.match(body, /adoptActivePrefetch\(text\)/, '点击时必须先领取预取句柄，不能随后被 removeSelectionIcon 取消');
  assert.match(body, /translateTextDirectly\(text\)/, '点击后走原翻译入口（缓存命中即同步渲染）');

  const adopt = extractBody(content, 'adoptActivePrefetch');
  assert.match(adopt, /bump\(/, '点击命中排队中的预取时必须提到队首（用户请求优先）');
  assert.match(adopt, /activePrefetch\s*=\s*null/, '领取后必须移交句柄（不再被取消）');
});

test('content.js：排队中（未发车）的预取被取消时同步作废在途条目', () => {
  const body = extractBody(read('content.js'), 'startSelectionPrefetch');
  // 只改 cancelled 标志不够：真实请求会接续这条注定抛 cancelled 的在途 Promise
  assert.match(body, /popupCache\.forgetInFlight\(text\)/,
    '未发车的取消必须作废缓存上下文里的在途条目');
  // 已发车（有 request 句柄）仍走真正的中止，不走作废
  assert.match(body, /state\.request\.cancel\(\)/, '已发车的取消必须真中止请求');
});

// ==================== 静默与优先级 ====================

test('content.js：预取失败完全静默（无提示、无错误条、无用户文本进控制台）', () => {
  const body = extractBody(read('content.js'), 'startSelectionPrefetch');
  assert.ok(!/showTranslationError/.test(body), '预取失败不得写错误态');
  assert.ok(!/Toast\.show/.test(body), '预取失败不得弹提示');
  assert.ok(!/showErrorBar/.test(body), '预取失败不得写错误条');
  assert.ok(!/console\./.test(body), '预取路径不得直接写控制台（用户文本不得进控制台）');
  assert.match(body, /\.catch\(/, '预取 Promise 必须有静默 catch（不产生未处理拒绝）');
});

test('content.js：用户真实请求走限流器优先通道（预取让路）', () => {
  const content = read('content.js');
  const body = extractBody(content, 'translateWithCache');
  assert.match(body, /prefetchLimiter\.run\(/, '用户请求必须经过限流器记账');
  assert.match(body, /user:\s*true/, '用户请求必须标记为高优先级');
});

test('page-translate.js：批量翻译同样接入全页限流器（用户请求也计入同一预算）', () => {
  const src = read('page-translate.js');
  ['translateSingleBlock', 'translatePdfParagraph'].forEach((name) => {
    const body = extractBody(src, name);
    assert.match(body, /pickerPrefetchLimiter\.run\(/,
      `${name} 的请求必须经全页共享限流器记账（否则批量 5 路 + 预取 2 路 = 7 路）`);
    assert.match(body, /user:\s*true/, `${name} 是用户真实请求，必须走优先通道`);
  });
});

test('content.js：关闭弹窗只中止弹窗自己的请求，不得连带杀掉预取', () => {
  const content = read('content.js');
  const closeBody = extractBody(content, 'closeExistingPopup');
  assert.match(closeBody, /cancelPopupStreamRequests\(\)/,
    '关闭弹窗必须走「只取消弹窗请求」的通道');
  assert.ok(!/streamClient\.cancelAll\(\)/.test(closeBody),
    '不得用 cancelAll 连带中止预取请求（用户点击接续在途预取时会永久 loading）');

  const streamBody = extractBody(content, 'requestTranslationStream');
  assert.match(streamBody, /streamClient\.request\(/, '弹窗请求必须用 request() 才能拿到句柄');
  assert.match(streamBody, /onRequest\(request\)/, '弹窗请求必须登记句柄');
});

test('共享模块在 manifest 与 pdf-viewer.html 中先于 content.js 加载', () => {
  const files = readManifest().content_scripts.flatMap((entry) => entry.js);
  assert.ok(files.includes('prefetch-policy.js'), 'manifest 未声明 prefetch-policy.js');
  assert.ok(files.indexOf('prefetch-policy.js') < files.indexOf('content.js'),
    'prefetch-policy.js 必须在 content.js 之前加载');

  const html = read('pdf-viewer.html');
  const policyIdx = html.indexOf('src="prefetch-policy.js"');
  const contentIdx = html.indexOf('src="content.js"');
  assert.notStrictEqual(policyIdx, -1, 'pdf-viewer.html 未加载 prefetch-policy.js');
  assert.ok(policyIdx < contentIdx, 'pdf-viewer.html 中 prefetch-policy.js 必须先于 content.js');
});
