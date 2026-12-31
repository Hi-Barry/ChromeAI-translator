# 仓库指南

> 自动生成于 2026-07-31。Chrome 扩展 (MV3) 双语翻译助手，当前版本 v1.11.5（以 `manifest.json` 为准，由 tests/code-health.test.js 校验）。

---

## 项目概述

**AI翻译助手** — 一个 Chrome Manifest V3 扩展，提供四种翻译入口：

- **网页选区翻译**：选中文本弹出翻译弹窗 + 右键菜单。
- **区块翻译（FAB + Picker）**：点击页面区块整体翻译。
- **侧边栏翻译（Side Panel）**：点击扩展图标打开，手动输入文本翻译，带历史记录。
- **PDF 查看器**：内置 PDF.js 完整 Viewer，支持扫描件 OCR 翻译、去水印。

两种翻译引擎：

- **本地离线 AI**：基于 Chrome 内置的 TranslateKit API (`window.Translator` / `window.ai.translator`)，无需网络。
- **远程 LLM API**：兼容 OpenAI 的任意 API（DeepSeek、智谱 GLM、Kimi、MiniMax、阶跃星辰、Qwen、豆包、混元、OpenRouter、OpenCode 等，其余走「自定义模型」）。

**流式输出**：远程文本请求默认以 `stream:true` 发出；流式与否只在 `remote-assembly.js` 的 `buildTextRequest` 一处决定（按 `config.streamOutput` 同时给出 `body.stream` 与 `needsStreaming`，调用方只消费 `needsStreaming`、不得覆写请求体）。正文增量经内容脚本/侧边栏到后台的长连接推送，按 50ms 合并进结果区；思考模型的推理只驱动「思考中 · Ns」计时，推理原文不渲染。设置页「流式输出」开关（`streamOutput`，默认开）关闭后请求体带 `stream:false`，弹窗与侧边栏都退回一次性请求（第三方代理不支持流式时的逃生门）。

**预翻译**（远程模式，`prefetchTranslation`）：在翻译图标出现、进入区块选段模式时，提前翻译少量 ≤100 码点的短文本（选段模式取首屏内最多 3 块）；产物先进内存缓存，用户真的点击命中后才提升为正式条目落盘——**点击命中的那条会正常写入持久缓存**，只有始终没被点击的产物才只存在内存里。

纯原生 JS，零构建步骤，无任何 npm 依赖。PDF.js v6.5.438（手动 vendored）实现 PDF 查看与翻译。

---

## 架构与数据流

### 文件连接图

```
manifest.json
 ├── background.js (Service Worker)
 │    ├── chrome.runtime.onMessage ← 所有 content script / 扩展页（一次性通道）
 │    ├── chrome.runtime.onConnect('ai-translator-stream') ← 弹窗/侧边栏长连接（流式增量）
 │    ├── chrome.tabs.sendMessage → 普通页 content script
 │    ├── chrome.runtime.sendMessage → 扩展页 (PDF viewer)
 │    ├── chrome.scripting.executeScript → MAIN world 注入离线 AI
 │    ├── chrome.webNavigation / webRequest / tabs.onUpdated — PDF 三重拦截
 │    ├── chrome.contextMenus / chrome.commands — 右键菜单 + 快捷键
 │    └── chrome.sidePanel.setPanelBehavior — 点击图标打开侧边栏
 │
 ├── config.js — 共享配置枢纽，通过 window.* 全局导出 + 调试日志开关 debugLog()
 │    ├── content_scripts[0] 中在 content.js 前加载（第二个入口复用同一隔离世界的全局）
 │    ├── background.js 用 importScripts(chrome.runtime.getURL('config.js')) 加载
 │    ├── options.html 用 <script> 加载
 │    ├── sidepanel.html 用 <script> 加载
 │    └── pdf-viewer.html 用 <script> 加载
 │
 ├── 共享模块（双模式加载：浏览器全局 + node:test；改动后跑 `node --test`）
 │    ├── text-split.js — 句子切分与 2000 字符阈值（区块翻译切分策略）
 │    ├── sse-parser.js — SSE 解析（createSSEParser 增量接口 + parseSSEContent 整批契约）
 │    ├── translation-cache.js — 翻译缓存（键 v2|目标语言|引擎|原文；内存 LRU 100 + chrome.storage.local，IndexedDB 仅测试回退）
 │    ├── cache-context.js — 缓存上下文（getCache/setCache/withCache/forgetInFlight；同键在途去重、memoryOnly 预取只进内存；排队中被取消的预取要作废在途条目）
 │    ├── request-generation.js — 请求代际令牌（丢弃陈旧结果、还原作废在途请求）
 │    ├── http-request.js — HTTP 深模块（超时/重试/SSE 增量出口/外部中止，错误类型化并携带 partial）
 │    ├── remote-assembly.js — 远程请求组装（buildTextRequest 按 config.streamOutput 同时定 body.stream 与 needsStreaming，思考参数按厂商分支）
 │    ├── stream-channel.js — 长连接通道（客户端/服务端：增量·思考心跳·完成·错误·取消）
 │    ├── delta-buffer.js — 增量合并缓冲（50ms 节流，完成时整段写一次）
 │    ├── prefetch-policy.js — 预取策略（shouldPrefetch/decide：码点 ≤100 门槛 + 开关/生效模式门控；createPrefetchGuard：进行中/已完成去重状态机；getSharedLimiter：全页共享 6 路总并发、其中预取最多 2 路）
 │    ├── code-fragments.js — 内联 <code> 占位符（翻译前占位、译文还原）
 │    ├── picker-engine.js — 区块选区引擎（双模式加载，纯逻辑）：三级语义块（显式原子语义块 / 隐式叶子文本块 / 可升级分组容器）、控件附属文本与隐藏文本过滤（aria-labelledby/describedby 引用 id 的 O(1) Set）、可翻译文本提取（行内 <code> 占位 + 自然语言校验，纯代码跳过）、按指针位置命中区域（文字→原子块；容器留白/内边距/段落缝隙→按 DOM 归属命中所在容器区域；容器外空白→8px 行间容差或 null，绝不远距离吸附）与点击区域逐段批量翻译（普通分组容器 2..30 块，正文根 ARTICLE / role=article 最多 500 块以便整篇 README 一次框选；避开 nav/main/站点外壳）
 │    ├── toast.js — 页面轻提示唯一实现（Toast.show，info/warn/error 三色）
 │    └── message-utils.js — 消息协议（handleTabMessage 广播核对 / isExtensionPage）
 │    （共享模块只在唯一的 content_scripts[0] 中按依赖顺序声明一次；重复声明会重复执行，
 │     translation-cache 重跑还会重置 LRU）
 │
 ├── injectable-tabs.js — 本地 AI 注入目标选择（纯逻辑：isInjectableUrl / selectInjectableTabs；
 │    只经 background.js 的 importScripts 加载，不进 content_scripts，也不进 pdf-viewer.html）
 │
 ├── content.js (注入所有页) — 文本选择弹窗翻译
 │    ├── chrome.runtime.onMessage('trigger-translation')
 │    ├── chrome.runtime.connect(StreamChannel) ⇄ background — 增量/思考/完成/错误
 │    ├── window.__aiTranslatorShow* — 供 image-translate.js 直接调用弹窗
 │    └── 共享 CacheContext（LRU 100 + chrome.storage.local），增量经 DeltaBuffer 50ms 合并渲染
 │
 ├── page-translate.js (注入所有页) — 区块选区翻译编排 (FAB+Picker)
 │    ├── PickerEngine 接线：进入选区模式即建快照索引（collectBlocks），悬停只做内存几何命中（pickAtPoint）：
 │    │    指针在文字上框单段，在容器留白/内边距/段落缝隙上自动框所在容器，点击区域逐段批量翻译；
 │    │    滚动/缩放防抖 refreshRects、DOM 变更防抖重建快照；[ / ] / ↑↓ 或 Alt+滚轮 expandSelection 仍可手动升降级；
 │    │    整页翻译与选区点击、选段预取共用引擎的语义块识别与 extractText（缓存键同源）
 │    ├── chrome.runtime.sendMessage → background 翻译请求（一次性，区块不流式）
 │    ├── picker 单块与 PDF 段落先插进行中骨架，译文仍一次性插入
 │    └── 共享 CacheContext + RequestGeneration；translateBlocks() 每批 5 块，每个请求都经全页共享限流器（总并发 6、预取最多 2）
 │
 ├── image-translate.js (注入所有页) — 截图 OCR 翻译
 │    ├── chrome.runtime.sendMessage({action:'translate-image'|'capture-tab'})
 │    └── 直接调用 window.__aiTranslatorShowImage*；监听 'ai-translator:trigger-image-picker'（FAB 菜单）
 │
 ├── sidepanel.html+js+css — 侧边栏翻译面板（点击扩展图标打开）
 │    ├── chrome.runtime.connect(StreamChannel) ⇄ background — 增量渲染（结果区限高内滚、贴底才跟随）
 │    ├── 「流式输出」关闭或传输层失败 → chrome.runtime.sendMessage({action:'translate'})（一次性通道）
 │    ├── <script src="config.js"> 读取模式徽章
 │    └── localStorage 'sidepanel_history' 存历史（上限取 historyLimit，默认 300 条）
 │
 ├── options.html+js — 设置页
 │    └── chrome.storage.sync CRUD（含「流式输出」开关）
 │
 └── pdf-viewer.html+init.js — PDF.js 完整 Viewer
      ├── 通过 <script> 直接加载 config.js / content.js / picker-engine.js / page-translate.js / image-translate.js / stream-channel.js / delta-buffer.js 等（非 content_scripts）
      └── 去水印：右键菜单 'pdf-toggle-watermark' ↔ background 'toggle-watermark'/'update-watermark-menu'
```

### 消息协议

所有消息格式：`{ action: string, ...payload }`。响应格式：`{ success: boolean, ...result }` 或 `{ success: false, error: string }`。

| Action | 发送方 → 接收方 | 用途 |
|--------|----------------|------|
| `translate` | content/page-translate/sidepanel → background | 翻译文本 |
| `translate-image` | image-translate → background | 多模态图片翻译 |
| `capture-tab` | image-translate → background | 截取视口 |
| `testConnection` | options → background | 测试 API 连通性 |
| `update-watermark-menu` | pdf-viewer → background | 同步「去水印」右键菜单标题 |
| `trigger-translation` | background → content | 选中文本翻译 |
| `trigger-page-translate` | background → page-translate | 进入选区翻译模式 |
| `trigger-page-translate-all` | background → page-translate | 整页翻译（收集 body 全部叶子文本块批量翻译；PDF viewer 拒绝） |
| `revert-page-translate` | background → page-translate | 移除页面全部翻译块（还原原文） |
| `trigger-image-translate` | background → image-translate | 进入图片选区模式 |
| `toggle-watermark` | background → pdf-viewer | 切换 PDF 去水印 |
| `clear-page-translate-cache` | options → page-translate | 清除 FAB 缓存 |

**一次性通道仍然保留**：`translate` 继续服务非流式场景——区块/整页批量、图片翻译，以及侧边栏/弹窗在「流式输出」关闭或长连接传输层失败（且尚未渲染任何增量）时的降级。它一次请求拿完整结果，响应格式不变。

**长连接通道（流式翻译）**：端口名 `ai-translator-stream`（`StreamChannel.PORT_NAME`）。内容脚本与侧边栏各自 `chrome.runtime.connect` 到 background；每条消息都带 `requestId`，长连接天然一对一、不需要 `_targetTabId` 广播核对，迟到/串号消息直接丢弃。

| 方向 | `type` | 用途 |
|------|--------|------|
| 客户端 → 后台 | `translate` | 发起流式翻译 `{ requestId, text }` |
| 客户端 → 后台 | `cancel` | 中止在途请求：弹窗关闭、重新翻译/清除、预取被更新的选中取代、选段模式退出/PDF 翻页；长连接断开时后台自行中止该连接上全部在途请求 |
| 后台 → 客户端 | `delta` | 正文增量 `{ delta }`（推理原文不走这里） |
| 后台 → 客户端 | `thinking` | 思考心跳 `{ seconds }`，每秒一次，UI 显示「思考中 · Ns」 |
| 后台 → 客户端 | `done` | 完成 `{ translation, mode }`；网关无视 `stream` 返回普通 JSON 时也只发这一条（整段一次渲染） |
| 后台 → 客户端 | `error` | 失败 `{ error, partial?, cancelled? }`；`partial` 是已累积半截（UI 保留），`cancelled` 是主动中止（静默不提示） |

**关键通信细节**：

- **普通页 vs 扩展页**：`sendTabTrigger()` 检测 `tab.url.startsWith('chrome-extension://')`，普通页用 `chrome.tabs.sendMessage`，扩展页用 `chrome.runtime.sendMessage`（广播，接收方用 `chrome.tabs.getCurrent()` 核对 `_targetTabId`）。
- **content.js ↔ image-translate.js**：直接调用 `window.__aiTranslatorShowImagePopup/Error/Loading`（同一 content script 隔离世界，无 IPC 往返；CustomEvent 兜底路径已删除）。
- **page-translate.js → image-translate.js**：FAB 菜单通过 `window.dispatchEvent(new CustomEvent('ai-translator:trigger-image-picker'))` 触发。
- **content_scripts 只有一个入口**：共享模块与页面脚本按依赖顺序在 `manifest.json` 的同一条 `content_scripts[0]` 中声明一次（`config → text-split → translation-cache → cache-context → request-generation → message-utils → stream-channel → delta-buffer → prefetch-policy → code-fragments → toast → content → picker-engine → page-translate → image-translate`）。重复声明会重复执行（`translation-cache` 重跑会重置 LRU），`tests/code-health.test.js` 守卫这份顺序（含 `picker-engine.js` 必须在 `code-fragments.js` 之后、`page-translate.js` 之前）。
- **长连接 vs 广播**：流式调用一律走长连接；扩展页（PDF viewer）里的 `_targetTabId` 广播核对只服务一次性 `trigger-*` 消息。
- **config.js 多重加载**：service worker 用 `importScripts`，options/sidepanel 用 `<script>`，content script 在 manifest 中声明。确保所有修改兼容三种上下文。

### 翻译管道

```
用户操作 → trigger
  ├── 选文本 → content.js → cache? → 长连接（默认）或一次性
  │     ├── StreamChannel ⇄ background → getEffectiveMode()
  │     │     ├── LOCAL → chrome.scripting.executeScript(MAIN world) → done 整段
  │     │     └── REMOTE → request(..., stream: needsStreaming) → delta… → done
  │     └── 「流式输出」关闭 / 传输层失败且尚无增量 → 'translate' 一次性通道
  │
  ├── 侧边栏输入 → sidepanel.js → StreamChannel → background（同上）
  │     └── 完成后整段写一次并写入 localStorage 历史
  │
  ├── FAB/快捷键 → page-translate.js → Picker Mode（不流式）
  │     └── picker-engine 快照索引 → 悬停内存命中（pickAtPoint：文字=原子块，容器留白=容器区域）
  │           → click region → CacheContext → 'translate' → 逐段 insertTranslation()
  │
  ├── 整页翻译 → page-translate.js → PickerEngine.collectBlocks(body) → 批量 translateBlocks()
  │     └── 与选区点击/选段预取共用语义块识别、附属控件剔除、纯代码跳过与文本提取
  │
  └── 截图 → image-translate.js
        ├── PDF canvas → 裁剪灰度化
        ├── captureVisibleTab → 裁剪灰度化
        ├── 页面元素 → 兜底
        └── → background → translateWithImageAPI(OpenAI Vision)
```

---

## 关键目录

| 路径 | 用途 |
|------|------|
| `./` | 所有源文件在根目录，无 src/ 分层 |
| `icons/` | PNG 图标 (16/48/128) + HTML5 Canvas 生成器 |
| `vendor/pdfjs/` | PDF.js v6.5.438 手动 vendored（build/ + web/ + wasm/ + iccs/） |
| `docs/` | README.zh-CN.md（中文版 README，英文版在根目录 README.md） |
| `.github/workflows/` | CRX 发布工作流 |

---

## 开发命令

```bash
# 无构建步骤 — 直接在 chrome://extensions 加载解压目录
# 需开启两个 chrome://flags:
#   chrome://flags/#translation-api
#   chrome://flags/#optimization-guide-on-device-model

# 纯逻辑模块测试（Node 内置 runner，零 npm 依赖）:
node --test

# 浏览器冒烟测试（真实 Chrome + 内置 mock，零 npm 依赖；断言随票增长）:
node scripts/e2e/smoke.mjs                 # 默认 headless
node scripts/e2e/smoke.mjs --headed        # 可见窗口排查
CHROME_PATH=/path/to/chrome node scripts/e2e/smoke.mjs
# 并行 worktree 必须分开端口，否则互相抢占：
E2E_CDP_PORT=9334 E2E_FIXTURE_PORT=8900 node scripts/e2e/smoke.mjs
# 拉长 SSE 分片/尾包延迟，稳定「首增量先于完成」断言：
E2E_STREAM_DELAY_MS=200 E2E_STREAM_TAIL_MS=800 node scripts/e2e/smoke.mjs

# 发布（触发 GitHub Actions CRX 打包）:
git tag v<version>
git push origin v<version>

# 本地打包（需 Chrome 命令行）:
google-chrome --headless --pack-extension=./ChromeAI-translator \
  --pack-extension-key=./key.pem
```

---

## 代码约定与常用模式

### 命名

| 风格 | 示例 | 适用场景 |
|------|------|----------|
| `camelCase` | `handleMouseUp`, `loadConfig` | 变量/函数 |
| `UPPER_SNAKE_CASE` | `TRANSLATION_MODE`, `DEFAULT_CONFIG` | 全局常量（window 导出） |
| `kebab-case` | `.ai-picker-overlay`, `.translator-header` | CSS 类名 |
| `sp-*` | `.sp-header`, `.sp-btn-primary` | sidepanel.css 专属前缀 |

### 异步模式

- **优先 async/await**：几乎所有异步函数使用 `async function` + `await`。
- **Promise 包装**：`chrome.scripting.executeScript` 等回调式 API 用 `new Promise` 包装。
- **定时器**：`setTimeout` 实现超时 (AbortController)、防抖 (200ms / 缓存写入 500ms)、加载提示延迟 (8s)、增量合并窗口 (50ms)。
- **流式 SSE**：统一走 `request(..., { stream, onDelta, onReasoning, signal })`；解析器 `createSSEParser` 同时提供增量与整批两种接口，思考模型的 `reasoning_content` 只走 `onReasoning`（驱动计时），不参与累积、不进结果区。

### 错误处理

- **try/catch 包裹所有 async 操作**，参考 `translateWithAPI`、`loadConfig`。
- **`getFriendlyErrorMessage()`** 按 HTTP 状态码 → 错误名 → 原始消息 三级降级。
- **`formatDiagnosticError()`** 生成多层诊断（技术原因 + 可能原因 + 建议）。
- **重试**：网络错误最多 2 次（1s 间隔起、随次数递增），429 限流独立重试（优先 `Retry-After`），HTTP 4xx/abort 不重试；一旦已收到部分译文就不再重试（避免界面重复）。

### 存储策略

- **`chrome.storage.sync`**：用户配置（`DEFAULT_CONFIG` 当前 27 个键，含 UI 主题 `uiTheme`、流式开关 `streamOutput`、预翻译开关 `prefetchTranslation` 与调试开关 `debugLog`）。`get(DEFAULT_CONFIG)` 自动合并默认值。
- **`chrome.storage.local`**：弹窗位置 `popupPos`（拖动持久化，无需跨设备同步，避开 sync 写入配额）与译文缓存 `translation_cache_v1`（值为 `{ [cacheKey]: 译文 }`）。
- **`localStorage`**：仅 sidepanel.js 存翻译历史（键 `sidepanel_history`，上限取配置 `historyLimit`，默认 300 条）。
- **实时同步**：`chrome.storage.onChanged` 监听在 content.js、options.js、sidepanel.js、cache-context 中都有。
- **内存 LRU Cache**：由 `translation-cache.js` 统一维护（100 条）。缓存键 = `v2|<目标语言>|<engineId>|<原文>`；`engineId` 按**实际生效引擎**记账：本地固定 `local`，远程为 `remote:<模型>:<端点摘要>`（FNV-1a/base36）。执行期降级（偏好本地但页面不可注入、后台改走远程）时，写入方把**响应里返回的实际 mode** 带进 `withCache`（`{ value, mode }`）或 `setCache`（`options.mode`），读路径用同一维度，不能按偏好模式记账。换模型、换端点或键版本升级后旧条目自然不命中。持久层只留最近 800 条（插入顺序淘汰），写入 500ms 防抖。
- **IndexedDB**：**只在没有 `chrome.storage.local` 的环境（node 测试）作回退**（库名 `ChromeAITranslateCache`，表 `translations`，v2）。浏览器里译文一律写扩展存储，不写被访问网站的 origin。
- **查询/写入路径**：`CacheContext.withCache` 统一为 LRU → 持久层 → 取数 → 回填，同键并发共享同一个在途 Promise；预取用 `{ memoryOnly: true }` 只进 LRU，被真实命中时才提升落盘。
- **调试日志**：`debugLog()` 默认关闭，仅当 `chrome.storage.sync` 中 `debugLog: true` 时输出；用户文本不进控制台。

### DOM 操作约定

这是项目中**最重要的一组模式**，违反其中一个就会在 PDF viewer 中断：

1. **挂载点**：弹窗、FAB、遮罩层全部挂到 `document.documentElement`（不是 `document.body`），避开 PDF.js `#outerContainer` 的独立 stacking context。
2. **z-index 强制**：`element.style.setProperty('z-index', '2147483647', 'important')`（32-bit int 最大值）。
3. **Capture 阶段事件**：`addEventListener(type, handler, true)`（第三个参数 `true`），避免 PDF.js 在 bubble 阶段 `stopPropagation` 拦截。
4. **`setProperty` 而非 HTML style**：遵守 CSP `style-src 'self'`。
5. **XSS 防护**：`safeFormatText()` 转义 `&<>`，换行/空格转 HTML 后使用 `innerHTML`。
6. **sidepanel 例外**：sidepanel 是扩展自带页面，无宿主页面冲突，CSS 无需 `!important`，直接操作 `document.getElementById`。

### 通信模式

- **content script 间通信**：同一声明组（`page-translate.js` + `image-translate.js`）通过 `window.dispatchEvent(new CustomEvent(...))` 和 `window.__*` 全局函数。
- **content ↔ background（一次性）**：`chrome.runtime.sendMessage` + `onMessage`，异步响应通过 `return true` 保持通道。
- **content/侧边栏 ↔ background（流式）**：`chrome.runtime.connect({ name: StreamChannel.PORT_NAME })` 长连接，按 `requestId` 推送 `delta`/`thinking`/`done`/`error`，客户端用 `cancel` 中止。
- **发送方自动适配**：`sendTabTrigger()` 封装了普通页 → `tabs.sendMessage`、扩展页 → `runtime.sendMessage` 广播的分支逻辑。

### MAIN world 注入约束

本地 AI 翻译使用**两段式注入**（`ScriptInjection` 不支持 `code` 字符串）：

1. `executeScript({ files: ['builtin-ai-core.js', 'builtin-ai-inject.js'], world: 'MAIN' })` — 核模块以 top-level var 注册全局 `BuiltInAICore`，注入脚本把主流程注册到 `window.__aiTranslatorBuiltIn`
2. `executeScript({ func: callInjectedBuiltIn, args: [text, targetLang] })` — 自包含短函数携带参数调用

约束：

- 注入目标由纯模块 `injectable-tabs.js` 的 `selectInjectableTabs` 选：**当前窗口活动标签页优先**，其余候选按 tab id 升序兜底，并排除发起方；只认 http(s) 普通页（扩展页 / `chrome://` 不可注入）。该模块只经 `background.js` 的 `importScripts` 加载，不进 `content_scripts`，也不进 `pdf-viewer.html`
- 注入脚本（builtin-ai-inject.js）只能引用注入的全局 `BuiltInAICore` 与 `window`（MAIN world 可用），不能引用任何扩展 API
- 注册 `window.__aiTranslatorBuiltIn` 是**无条件覆盖**：页面可以预置同名全局，等后台把用户原文传进来——绝不「已注册就跳过」
- 核逻辑（诊断/语言检测/超时）单份定义于 builtin-ai-core.js（node 可测），注入文件引用同一全局
- 兼容新旧 API 命名空间：`window.Translator` / `window.ai.translator`、`window.LanguageDetector` / `window.ai.languageDetector`
- `Translator.create({sourceLanguage:'en'})` 在 Chrome 138+ 是**必填**参数

### CSS 约束

- **注入页面的 CSS**：使用 `!important` + `z-index: 2147483647` 避免被宿主页面覆盖。
- **扩展页自身的 CSS**（options.css / sidepanel.css）：不使用 `!important`，使用 CSS 变量体系 `--primary`, `--accent` 等。
- **CSP 要求**：manifest 中 `script-src 'self' 'wasm-unsafe-eval'`，pdf-viewer.html 额外允许 `worker-src blob:`。

### 状态管理

| 作用域 | 状态 | 位置 |
|--------|------|------|
| Service Worker | 无持久状态，每次请求重新 `loadConfig()` | background.js |
| Service Worker | `recentRedirects` Map（PDF 去重，5s 窗口，max 100，内存） | background.js |
| content.js IIFE 闭包 | `selectedText`, `currentPopup`, `userConfig`, `popupCache`, `popupPhase`, `streamClient`, 增量写入器等 | content.js |
| page-translate.js IIFE 闭包 | `pickerActive`, `currentPick`（PickerEngine Selection）, `pickerEngine` 快照, `fallbackPickerEngine`, `fabDismissed`, `blockCache`, `pageAllTranslating` 等 | page-translate.js |
| image-translate.js IIFE 闭包 | `pickerActive`, `isDragging` 等 | image-translate.js |
| sidepanel.js 全局 | `_resultText`, `_resultMode`, `_stream`（active/pinned）, `_streamRequest`, `dom` 引用 | sidepanel.js |
| 持久化配置 | `chrome.storage.sync`（27 个键） | 全局 |
| 弹窗位置 | `chrome.storage.local['popupPos']` | content.js |
| sidepanel 历史 | `localStorage['sidepanel_history']`（上限 `historyLimit`，默认 300） | sidepanel.js |

---

## 重要文件速查

| 文件 | 核心职责 |
|------|----------|
| `config.js` | 唯一配置枢纽：默认值（含 `streamOutput` 与 `prefetchTranslation`）、**模型清单（`TEXT_MODEL_OPTIONS`/`IMAGE_MODEL_OPTIONS`/`PROVIDER_BASE_URLS`/`PROVIDER_PRESETS`）**、`LEGACY_MODEL_MAP` 与 `migrateModelConfig()`、`THINKING_MODEL_PATTERNS`、`detectProvider()`、语言映射、错误消息、工具函数、`debugLog()` 开关 |
| `manifest.json` | MV3 清单：权限、content_scripts（单入口、依赖顺序）、background、快捷键、side_panel |
| `background.js` | Service Worker：翻译路由/执行、PDF 拦截、右键菜单、侧边栏 |
| `content.js` | Content Script：文本选择弹窗、CSS 适配、拖动/缩放（缓存经缓存上下文模块）；选区入口只接受 `event.isTrusted === true` 的真实 mouseup（合成事件不弹图标、不预取） |
| `page-translate.js` | 区块选区翻译编排：Picker Mode 生命周期（事件、覆盖层、滚动/缩放刷新、DOM 变更防抖重建、rAF 合帧）、FAB 三项菜单、PDF 文本层段落模型、整页收集与 `translateBlocks()` 批量（每批 5 块，请求经全页共享限流器）；语义块识别/文本提取/命中/升降级全部委托 `picker-engine.js` |
| `picker-engine.js` | 区块选区引擎（共享纯逻辑，双模式加载，node 可测）：三级语义块（显式原子语义块 / 隐式叶子文本块 / 可升级分组容器：普通容器 2..30 块，正文根 ARTICLE / role=article 最多 500 块，避开 nav/main/站点外壳）、控件附属文本与隐藏文本过滤（`aria-labelledby`/`aria-describedby` 引用 id 建 O(1) `Set`）、可翻译文本提取（行内 `<code>` 占位 + 自然语言校验，纯代码跳过）、快照索引与区域命中（指针在文字上→原子块；在容器留白/内边距/段落缝隙上→按 DOM 归属命中所在容器并整块逐段翻译；容器外空白→8px 行间容差或 null，禁区立即返回空，绝不远距离吸附）、手动升降级（`expandSelection`，快捷键保留为可选能力）；`extractText` 供选区点击、整页翻译与选段预取同源取文本。声明顺序守卫见 `tests/code-health.test.js`（manifest 与 pdf-viewer.html 各一次，`code-fragments.js` 之后、`page-translate.js` 之前） |
| `image-translate.js` | 截图 OCR 翻译：PDF canvas/ captureVisibleTab/ 页面元素三种截图 |
| `text-split.js` | 共享纯逻辑：句子切分（中英文标点 + 缩写豁免）与 2000 字符阈值 |
| `code-fragments.js` | 内联 `<code>` 占位符模块：翻译前占位、译文还原，混合块中代码片段保持原样 |
| `remote-assembly.js` | 远程 LLM 组装模块：buildTextRequest/buildImageRequest（URL/headers/prompt/思考参数，校验文案与既有一致） |
| `sse-parser.js` | 共享纯逻辑：SSE 解析（`createSSEParser` 增量接口 + `parseSSEContent` 整批契约，data:/[DONE]/结尾 flush） |
| `http-request.js` | HTTP 深模块：错误归一/超时/重试/SSE 增量出口（onDelta/onReasoning）/外部中止（signal）/错误携带 partial，fetch 可注入（request seam） |
| `stream-channel.js` | 长连接通道：createClient（translate/request/cancelAll/dispose）+ createServer（handlePort），按 requestId 推送增量/思考心跳/完成/错误并中止 |
| `delta-buffer.js` | 增量合并缓冲：50ms 窗口把高频增量合并为整段写入，finish 整段写一次（读屏只播一次） |
| `prefetch-policy.js` | 预取策略（纯逻辑）：`shouldPrefetch` 按码点 ≤100 判定（`[[cN]]` 按代码实际长度计入）、`decide` 单点门控（开关 + 实际生效模式 + 门槛）、`createPrefetchGuard` 去重（进行中不重发、成功永久去重、取消/失败释放）、`createLimiter`/`getSharedLimiter` 全页共享 6 路总并发（预取最多 2 路；用户请求优先、`bump` 提队首）；选区图标与选段模式两个触发点共用 |
| `cache-context.js` | 缓存上下文模块：getCache/setCache/withCache/forgetInFlight（同键在途去重、memoryOnly 预取），键维度由 storage 订阅单点维护；执行期降级时写入按响应返回的实际 mode 记账（`{ value, mode }` / `options.mode`），读路径同维度（cache store seam）；`forgetInFlight(text)` 作废「已登记但还没发车」的在途条目——排队中被取消的预取必须靠它作废，否则后续同键真实请求会接续这条注定 cancelled 的 Promise |
| `translation-cache.js` | 共享缓存模块：键 `v2\|目标语言\|engineId\|原文`（远程含模型 + 端点摘要），内存 LRU 100 + `chrome.storage.local`（800 条、500ms 防抖），IndexedDB 仅测试回退 |
| `builtin-ai-core.js` | 本地 AI 纯核：TIMEOUTS/withTimeout/detectSourceLanguage/formatDiagnosticError，注入 MAIN world 注册全局（源码单份，node 可测） |
| `builtin-ai-inject.js` | 本地 AI 注入脚本：主流程 + **无条件覆盖**注册 `window.__aiTranslatorBuiltIn`（files 注入，引用全局 BuiltInAICore；页面预置的同名全局会被覆盖） |
| `injectable-tabs.js` | 本地 AI 注入目标选择（纯逻辑）：`isInjectableUrl` 只认 http(s) 普通页；`selectInjectableTabs` 当前窗口活动页优先、其余按 tab id 升序、排除发起方。只经 `background.js` 的 `importScripts` 加载，不进 `content_scripts` |
| `request-generation.js` | 共享请求代际令牌：`begin`/`epoch`/`invalidate`/`isCurrent`（丢弃陈旧结果、还原作废在途请求） |
| `message-utils.js` | 共享消息协议：`handleTabMessage` 广播核对 / `isExtensionPage` |
| `toast.js` | 页面轻提示唯一实现：`Toast.show(message, type)`，info/warn/error 三色 |
| `sidepanel.js` | 侧边栏：双视图切换、流式增量渲染（限高内滚/贴底跟随）、尊重 `streamOutput`（关闭时走一次性通道）、传输层失败降级、localStorage 历史（上限可配，按天分组） |
| `sidepanel.html` | 侧边栏 UI：主视图（输入+结果）+ 历史视图 |
| `sidepanel.css` | 侧边栏样式（`sp-*` 前缀，CSS 变量体系） |
| `options.js` | 设置页：配置 CRUD、模型/地址胶囊渲染（单一数据源 config.js）、选中模型自动回填地址、语言包检测、API 测试、UI 绑定 |
| `options.html` | 设置页 HTML：胶囊标签页（引擎/文本/图片/界面/快捷键），软糖大卡片布局 |
| `options.css` | 设置页样式：软糖主题，CSS 变量体系 |
| `translator-popup.css` | 弹窗样式：软糖主题（聊天气泡 + 胶囊按钮）、Flex、8 边/角 resize handle |
| `page-translate.css` | 区块翻译样式：软糖 FAB 圆球 + 托盘菜单、高亮框、翻译块 |
| `pdf-viewer.html` | PDF.js 完整 Viewer UI（修改自官方 viewer.html） |
| `pdf-viewer-init.js` | 初始化：拦截 `?file=`、配置 Worker/路径、加载 PDF、权限检查、去水印（识别 + 遮罩层） |
| `watermark.js` | 水印识别纯逻辑：图层名匹配、斜角/字号/跨页重复度判定、算子走查、像素安全校验 |
| `pdf-polyfill.js` | `Math.sumPrecise` polyfill（Kahan 求和） |
| `README.md` | 英文版 README |
| `docs/README.zh-CN.md` | 中文版 README |
| `vendor/pdfjs/build/pdf.mjs` | PDF.js 核心库 v6.5.438（渲染已拆到 `pdf.renderer.mjs`） |
| `vendor/pdfjs/web/viewer.mjs` | PDF.js Viewer 应用 UI |

### 配置存储键清单

> **权威来源**：`config.js` 的 `DEFAULT_CONFIG`（sync 默认值）与 `CACHE_STORAGE_KEY`（缓存键）。本节只解释分组意图，不复制完整键表，避免与代码漂移。

- **chrome.storage.sync（`DEFAULT_CONFIG`，当前 27 个键）**：文本/图片翻译的 API 配置、UI 偏好（含 `fabPos`）、功能开关、`historyLimit`、`debugLog`，以及 `streamOutput`（默认 `true`，「流式输出」逃生门）与 `prefetchTranslation`（默认 `true`，仅远程生效的预翻译开关）。
- **chrome.storage.local**：弹窗位置 `popupPos`（高频写入，避开 sync 配额）与译文缓存 `translation_cache_v1`（`{ [cacheKey]: 译文 }`）。
- **IndexedDB**：仅在无 `chrome.storage.local` 的环境（node 测试）作为缓存回退，不再写入被访问网站的 origin。
- **预翻译开关 `prefetchTranslation`**：默认 `true`，**仅远程模式生效**；本地模式置灰、不预取（每次调用都重建翻译器实例，冷启动预取是负收益）。触发点只有两个：选区翻译图标出现（≤100 码点）与进入选段模式（首屏内最多 3 个短块）；预取产物只进内存，命中后才落盘。去重语义：同一文本进行中不重发、成功永久去重（避免二次读取把未点击产物提升落盘）、取消/失败释放以便重试。

`loadConfig()` 从 storage.sync 加载并合并 `DEFAULT_CONFIG`。`getEffectiveMode()` 在 REMOTE 无 API Key 时自动降级 LOCAL。

---

## 运行时与工具链偏好

| 项目 | 值 |
|------|-----|
| **运行时** | Chrome MV3（无 Node/Bun 等） |
| **包管理** | 无（零 npm 依赖） |
| **构建** | 无 |
| **语言** | 纯 JavaScript（ES2020+），无 TypeScript |
| **排版工具** | 无 Prettier/ESLint |
| **PDF 库** | PDF.js v6.5.438（vendored 于 `vendor/pdfjs/`） |
| **CI** | GitHub Actions（仅 release CRX 打包） |
| **存储** | `chrome.storage.sync` + `chrome.storage.local` + IndexedDB + localStorage |

---

## PDF 主场景（重点）

- **文本型 PDF 优先走文本层**：`page-translate.js` 把 `.textLayer` 的 span 按行聚簇 → 按栏串链成段落（见下）→ 提供两处入口：FAB「翻译本页」与 picker 点段落。译文以**原位浮层**呈现：下方有空白就贴下方，否则原位覆盖该段落（自动缩字号 + 内部滚动），浮层互不重叠；点击浮层可临时隐藏看原文。
- **段落模型必须分栏**：规格书多为双栏。用整页宽度判断"上一行是否满行"会永远判成不满行（实测一页切成 87 段），必须先用覆盖直方图找栏间空白沟（相对阈值，因为页眉/表格会横穿整页），再按栏各自串链、按栏各自算障碍物。字号差 >15% 断段并标记标题（浮层按标题字号渲染）；连续项目符号行归为一组翻译（单条只有一行高放不下译文）；一行高的密集表格单元直接跳过并在提示里报数。
- **图片/OCR 截图走主世界桥**：内容脚本在隔离世界拿不到 `PDFViewerApplication`，只能抠当前 canvas 像素（分辨率=当前缩放，默认视口正文仅 6–10px 高；缩放后立即框选还会抓到重渲染中的低清位图）。改为通过 `documentElement` 的 `data-ai-pdf-hires-*` 属性 + DOM 事件请求主世界用 `page.render({ transform })` 只渲染选区，实测 300×56 的选区拿到 900×168（3×，约 213ms）。
- **界面语言固定中文**：`pdf-viewer-init.js` 在 AppOptions 里写死 `locale: 'zh-CN'`，不跟随
  `navigator.language`（否则同一台机器上 PDF 工具栏是中文、内置英文兜底混着出现）。vendored 只带
  `zh-CN` / `zh-TW` 两份 FTL；`pdf-viewer.html` 的 `<link rel="resource" type="application/l10n">`
  指向 `vendor/pdfjs/web/locale/locale.json`，删掉这行就会退回英文（有守卫测试 + e2e 实测断言）。
- **不需要 Vision/OCR**：文本层翻译走普通文本管道（缓存/代际/降级一致）。扫描件无文本层时才回落到图片选区（Vision）。
- **去水印**：`watermark.js` 用 PDF 结构识别水印（斜角偏离正交 8–82° + 字号 ≥1.8× 正文中位 + 浅色填充/低 alpha + 跨页重复；图层名命中 watermark/confidential 等仅作证据），`pdf-viewer-init.js` 在**页面 canvas 之上叠一层自己的 canvas**，只在识别出的水印文字区域内把“浅色 + 中性色”像素刷白。页面 canvas 一个像素都不动，所以深色正文/彩色商标原理上不可能被误伤。文本层同步剔除水印 span（消除“选区幽灵方块”与“复制带水印字”）。
- **两条死路（别再走）**：① 整页改写页面 canvas（实测页眉暗像素 9904→6161、彩色像素 10830→3078，且与 pdf.js 分块绘制有竞态：慢机器水印复活、快机器页眉被抹）；② 用 `operationsFilter` 删水印算子（实测页眉块 op 382–439 整块不再绘制）。
- **vendor 升级流程（PDF.js）**：`vendor/pdfjs/` 是手工 vendored 的官方 `pdfjs-<v>-dist.zip`。
  1) 下载 https://github.com/mozilla/pdf.js/releases/download/v<ver>/pdfjs-<ver>-dist.zip
  2) `build/` 覆盖 `pdf.mjs` `pdf.worker.mjs` `pdf.renderer.mjs` `pdf.sandbox.mjs`（**保留**我们的
     `pdf.worker.polyfill.mjs` / `pdf.sandbox.polyfill.mjs` 包装，别用上游文件顶掉），删掉 `//# sourceMappingURL` 行。
     包装层两个必须守住的点：① 用**动态** import（静态 import 会在包装层顶层代码之前求值，
     `Math.sumPrecise` 补丁就晚了）；② sandbox 包装必须**透出 `QuickJSSandbox` 具名导出**
     （viewer 用 `import(bundle).then(m => m.QuickJSSandbox(wasmUrl))`，只做副作用导入会让 PDF 表单
     脚本初始化报 `TypeError: pdfjsSandbox.QuickJSSandbox is not a function`）
  3) `web/` 覆盖 `viewer.mjs` `viewer.css` + `cmaps/ standard_fonts/ wasm/ images/ iccs/`；
     `locale/` **只打包** `locale.json` + `zh-CN/` `zh-TW/` `en-US/` 三份 FTL（约 130KB，其余 111 种
     语言不要，PDF.js 只按需拉取选中的那一份）；`locale.json` 保持上游原样不裁剪。
     `en-US` 必须带上：它是上游的兜底语言，缺了以后任何非中文环境都会因为 404 得到**空串界面**
  4) **重新打 file:// 放行补丁**（`web/viewer.mjs` 的 `validateFileURL`：`origin === "null"` 且 `file:` 前缀时放行），
     否则扩展页打开本地 PDF 直接报 `pdfjs-loading-error`；有守卫测试
  5) `pdf-viewer-init.js` 的 `webviewerloaded` 里补齐 AppOptions：`workerSrc`（指向 polyfill 包装）、
     `sandboxBundleSrc`、`rendererSrc`、`wasmUrl`、`cMapUrl`、`standardFontDataUrl`、`iccUrl`、`locale` ——
     6.5 的默认值是相对文档的 `../build/`，在扩展根目录会解析到不存在的上级目录
  6) `pdf-viewer.html` 从新版 `web/viewer.html` 重新生成后**重新打我们的头部/尾部改动**（CSP 加 `file:`、
     l10n link 改指 `vendor/pdfjs/web/locale/locale.json`、加 polyfill + 本项目脚本列表）；6.4→6.5 新增了 `#signatureProperties` 等 DOM 节点，
     漏了会让 viewer 找不到节点报错
  7) 跑 `node --test` + `node scripts/e2e/smoke.mjs`（后者含 PDF 加载/文本层/翻译本页整条链路）
  8) 同步各处版本号：`AGENTS.md` / `README.md` / `docs/README.zh-CN.md` / `pdf-polyfill.js` 注释（有守卫测试比对 `pdf.mjs` 里的真实版本）
- **vendor 陷阱（已随版本变化）**：6.1.200 时我们给 `pdf.mjs` 打过 `operationsFilter(i, operatorList)` 双参补丁
  （对齐上游 PR #21868）；**6.5.438 上游已自带双参**，升级后不要重复打补丁。反过来 `viewer.mjs` 的
  file:// 放行补丁上游**仍然没有**，每次升级都必须补回。
- **vendor 陷阱**：`vendor/pdfjs/build/pdf.mjs` 的 `beginMarkedContentProps` 里**绝不能**按 `window.__pdfRemoveWatermark` 去跳过 `/Artifact` 内容块 —— Word 导出的规格书把**页眉、页脚、页码全部标成 Artifact**，那样会让它们随开关一起消失（实测整个页眉块 + 页脚 “1 / 59” 都没了）。这条已有守卫测试。
- 验证语料：TI NE555 数据手册（39 页文本型）、ESP32 数据手册、以及 `artifact.pdf`/`plain.pdf` 两份合成水印 PDF（`~/.pdftest` 生成器脚本不做入库）。

## 测试与 QA

> **UI/交互结论必须来自实测**：视觉、布局、动画、命中区域等判断以 `scripts/e2e/smoke.mjs` 或浏览器实测数据为准，不得只凭阅读 CSS 下结论——本仓库审计中仅凭 CSS 阅读得出的 4 条判断经实测后被证伪。

- **测试设施**：`node --test` 覆盖纯逻辑与源码级守卫（`tests/` 目录，零 npm 依赖）。`tests/code-health.test.js` 守卫 toast 单实现 / manifest 单入口且脚本顺序固定（含 `picker-engine.js` 的声明位置）/ pdf-viewer 脚本顺序 / 选中文本不进控制台 / AGENTS.md 版本号与 manifest 一致；`tests/guardrails.test.js` 守卫运行期脚本日志门控（`picker-engine.js` 也在名单内，不得裸 `console.log`）与文档规则。区块选区引擎的公开行为契约在 `tests/picker-engine.test.js`（语义块收集/文本提取与纯代码校验/aria 引用 O(1) 过滤/区域命中：文字=原子块、容器留白=容器区域、容器外空白=null、8px 容器外容差与禁区/折叠 `<details>`/小尺寸绝对定位卡片放行/容器升降级边界与外壳排除/热路径零样式读取与长文档索引性能）；页面接线在 `tests/picker-integration.test.js`（点击单块/容器批量、升降级键与滚轮、空白退出、进入/退出生命周期）；选段预取同源与取消语义在 `tests/picker-prefetch.test.js`。
- **浏览器 e2e（`check()` 断言随票增长）**：`node scripts/e2e/smoke.mjs` 用真实 Chrome + 内置 mock 端点跑装载、设置页、选区/流式/降级、整页、PDF 全链路，零 npm 依赖，退出码 0 表示全绿。区块选区真机用例覆盖：GitHub README 复合结构（正文内链接/纯链接段落/混合与纯行内代码单元格/页签栏/控件外壳/tooltip/容器留白与段落缝隙归属容器并批量逐段翻译/页面内容区域外空白点击退出且零请求/已翻译原文与译文块禁区/rAF 尾帧落位）、通用页（小尺寸绝对定位卡片放行、导航链接排除、纯代码不出框零请求）、全 `div` SPA（悬停文字框单段、卡片留白归属卡片容器、`]`/`[` 与 ↑↓/Alt+滚轮升降级仍可用、移出容器自动重置、点击容器批量翻译）、长页滚动与 fixed 祖先对齐，以及控件附属文本在选区/整页/预取均不外发。
  - `CHROME_PATH` 指定浏览器；`--headed` 打开可见窗口排查。
  - 并行跑多个 worktree 时必须分开端口：`E2E_CDP_PORT`（调试端口，默认 9333）与 `E2E_FIXTURE_PORT`（mock 端点，默认 8899），否则互相抢占。
  - SSE 分片 mock 的延迟开关：`E2E_STREAM_DELAY_MS`（分片间隔，默认 120）与 `E2E_STREAM_TAIL_MS`（尾包前等待，默认 500）；拉长可让「首个增量早于完成」的断言不受调度抖动影响。夹具按文本标记选行为：`[stream]`/`[burst]` 正常分片（后者密集分片）、`[think]` 先推理后正文、`[abortmid]` 吐两片后断连（仅首次请求，第二次用于验证重试）、`[sseempty]` 声明流式但为空、`[slow]` 稀疏分片（把「进行中」拖过 8 秒）、`[prefail]` mock 直接返回 400、`[delay]` 延迟 2 秒返回普通 JSON（制造「预取在途、用户已点」窗口）、预取用例 `[prefetch]`/`[prefetch-long]`（>100 码点）/`[prefetch-off]`（开关关闭）、选段模式夹具 `[pk-a]`/`[pk-b]`/`[pk-c]`（首屏三个短块）、`[pk-long]`（超门槛）、`[pk-far]`（首屏之外，`margin-top` 拉到 2400px）。
- **验证方式**：纯逻辑之外的行为以 e2e 或浏览器实测为准；IndexedDB 回退、真实第三方 API 仍手工验证（加载解压扩展 → 设置页填 key/model → 测试连接）。
- **已知边界条件**（新增功能时必检）：
  - PDF viewer 中所有 UI 元素必须挂 `documentElement` + capture 事件 + `setProperty('z-index', ...)`。
  - `chrome.scripting.executeScript` 的函数必须自包含。
  - 新 storage 字段需要同步更新 `DEFAULT_CONFIG`、设置页控件与保存白名单、读取方（content/background）与 `chrome.storage.onChanged` 监听器。
  - 新增流式入口：必须接 background 的 `partial` 透传与中止句柄（长连接断开/弹窗关闭/预取被取代），并保留 `streamOutput:false` 的一次性路径。
  - 新增预取入口：结果必须走 `CacheContext.withCache(..., { memoryOnly: true })`（只进内存、命中才落盘），失败静默。
  - 选区入口只认可信事件：`content.js` 的 mouseup 处理要求 `event.isTrusted === true`——页面脚本可以「程序化选区 + 合成 mouseup」在用户没点的情况下触发 ≤100 码点的预取外发；新增任何「选中即外发」的入口都要照此校验。
  - 选段模式预取的枚举范围：只取**视口内**的叶子文本块（复用整页收集器后再与视口求交集），按**光标距离**升序、等距按文档顺序；同一页同一段文本进行中不重发、成功永久去重、取消/失败可重试；每次进入最多 3 个（`PICKER_PREFETCH_MAX`）。PDF 只取**当前页**（光标所在页优先，否则视口内可见面积最大的一页），翻页防抖 180ms 后先 `cancelPage` 中止旧页在途预取再取新页；退出模式 `cancelAll` 中止全部在途（被点击接管的除外），排队中的不再发车；还原整页/清除缓存（`revertAll`）同样 `cancelAll`。选区图标的预取在图标消失（关闭弹窗/超时/被新选中替换）时中止，点击图标则接管该请求继续跑。
  - 图片翻译和文本翻译使用独立的 API 配置，互不影响。
  - `chrome.storage.sync` 有写入频率限制（1800次/小时，120次/分钟）；弹窗位置已改存 local，宽高写入有 1.5s 防抖。
  - 侧边栏本地翻译时不能直接读活动页（`frame with ID 0 is showing error page` 已修复）— 改用 background 中转。

### 已知反模式与陷阱

1. **MV3 的 content script / service worker 不能使用 ES 模块** — 它们是经典脚本，`export`/`import` 会直接崩溃；用 `window.*` 全局 + `importScripts()`。扩展页面不受此限制：`pdf-viewer.html` 里 PDF.js 的 `.mjs` 就以 `type="module"` 加载。
2. **本地 AI 两段式注入** — 核函数（诊断/语言检测/超时）在 builtin-ai-core.js 单份定义（node 可测），builtin-ai-inject.js 引用全局 `BuiltInAICore` 并注册 `window.__aiTranslatorBuiltIn`；背景层先 files 注入再 func 调用（`ScriptInjection` 不支持 `code`），改动注入机制时保持两段式。注册是**无条件覆盖**：页面可以预置同名全局截获用户原文或伪造译文，所以绝不「已注册就跳过」；注入目标由纯模块 `injectable-tabs.js` 选（活动页优先、按 id 升序兜底、排除发起方，只经 `background.js` 的 `importScripts` 加载，不进 `content_scripts`）。
3. **HTTP 请求统一走 `request()` 深模块** — 禁止在 background.js 直接写 fetch/SSE 解析/AbortController/重试循环；流式增量、外部中止与 `partial` 都从这一层出。错误已类型化（RequestError.type: http/network/timeout/aborted/parse），已带部分内容时**不重试**（重发会从头推增量、界面出现重复文本）。
4. **缓存读写必须经缓存上下文模块** — 键维度（目标语言 + 实际生效引擎）由模块订阅维护，不要在调用方自持状态机（会造成读写键分叉）；执行期降级（偏好本地但页面不可注入、后台改走远程）时，写入方把**响应里返回的实际 mode** 带进 `withCache`（`{ value, mode }`）或 `setCache`（`options.mode`），读路径用同一维度；预取/真实请求的同键去重也在这一层。取消**尚未发车**（还在限流器队列里）的预取时必须调 `forgetInFlight(text)` 作废这条在途条目：只改调用方的 cancelled 标志不够——后续同键真实请求会接续这条注定被取消的 Promise，只拿到 cancelled 并静默失败。
5. **PDF viewer 不支持选区/全文翻译** — PDF.js 将内容渲染为 canvas，DOM 不可选。
6. **`getEffectiveMode()` 不验证 API Key 有效性** — 仅检查空字符串，过期 key 不会触发降级。
7. **`splitSentences` 中文切分依赖 `text-split.js` 共享模块** — 英文缩写（Mr./U.S.）有豁免表，中文句末标点直接切；阈值 `SPLIT_THRESHOLD=2000` 内整段单请求。
8. **`_targetTabId` 广播机制** — 一次性 `trigger-*` 消息的接收方统一用 `MessageUtils.handleTabMessage`，新增扩展页/接收方不要再手写 `tabs.getCurrent` 核对；流式长连接天然一对一，不走广播。
9. **chrome.storage.sync 写入配额** — 弹窗位置已存 local；宽高写入 1.5s 防抖。
10. **纯逻辑共享模块（`text-split.js`/`sse-parser.js`/`translation-cache.js`/`cache-context.js`/`injectable-tabs.js`/`request-generation.js`/`http-request.js`/`remote-assembly.js`/`stream-channel.js`/`delta-buffer.js`/`prefetch-policy.js`/`code-fragments.js`/`picker-engine.js`/`toast.js`/`message-utils.js`）双模式加载** — top-level 无 chrome/DOM 依赖；浏览器用全局 var 绑定，node 用 `module.exports`；改动后必须跑 `node --test` 且同步更新 `manifest.json` content_scripts 与 `pdf-viewer.html` 的 `<script>` 列表。`injectable-tabs.js` 是例外：它只服务 Service Worker，只加进 `background.js` 的 `importScripts`，**不要**加进上面两份脚本列表。
11. **共享模块只在唯一的 content_scripts 入口按依赖顺序声明一次** — 重复声明会重复执行（`translation-cache.js` 重跑会重置 LRU）；新模块要同时加进 `manifest.json`、`pdf-viewer.html` 的 `<script>` 列表和 `tests/code-health.test.js` 的顺序断言（只服务 Service Worker 的 `injectable-tabs.js` 例外，见上一条）。
12. **流式中途超时/断流：保留半截，半截不写缓存** — 已渲染文本灰化留在原处（可选中复制），下方出现错误条与「重试」；缓存只在成功 resolve 时回填，半截只存在于界面。出现增量后禁止降级重发（会重复渲染并白烧配额）；中止来自客户端 cancel（弹窗关闭、重新翻译/清除、预取被更新的选中取代、选段模式退出 / PDF 翻页）与长连接断开，整页/PDF 批量仍走代际语义（丢弃陈旧结果，不逐条中止）。
13. **预取结果只进内存、命中才落盘** — `withCache(..., { memoryOnly: true })` 只写 LRU；同键真实请求加入在途 Promise 或真实命中时才提升为正式条目写持久层——**点击命中的那条会正常写入持久缓存**，只有始终未点击的产物才只留内存。预取失败完全静默；触发点只有翻译图标出现与进入选段模式，**不做「选中即发」**（用户放弃选中的比例不低，那等于无意图外发）。选段模式只在首屏、光标附近取 ≤3 个短块；PDF 只取当前页，翻页/退出即中止旧页与在途。排队中还没发车就被取消的预取，调用方要 `forgetInFlight(text)` 作废在途条目（见第 4 条）。
14. **本地模式不预取** — 本地每次调用都要重建 Translator 实例、首次还可能触发模型下载，冷启动预取是净负收益；等实例复用落地后才值得开。远程预取会把未点击的短文本发给翻译 API，设置页必须内联写明这一点。
15. **划词弹窗的控件全部在顶部右侧，只放图标不放文字** — `content.js` 的弹窗头部是
    「左侧占位 + 中间提手 + 右侧图标组」三段式 flex（`translator-header-spacer` /
    `translator-drag-indicator` / `translator-actions`），组内依次是目标语言(span，仅指示)、
    复制、重新翻译、固定、关闭，一律 22px 图标 + `title`/`aria-label`（不再有「复制/重新翻译/固定」
    文字胶囊，也没有底部操作条与语言胶囊）。实测固定 320px 高时正文区 292px（旧布局 ~213px）。
    两个约束：① 图标按钮必须 `mousedown` 调 `stopPropagation()`（否则弹窗开始拖动）；② 按钮组
    自身走 flex，别用绝对定位摆（历史上偏移算错就会互相叠压，有守卫测试）。
16. **“控件附属文本”过滤与隐藏文本剔除统一收口在 `picker-engine.js`** — 语义块收集、文本提取、
    选区悬停命中与选段预取共用同一套过滤规则（`isSubtreeExcluded` / `isElementHiddenWith`）：
    排除 `hidden`、`aria-hidden="true"`、`role="tooltip"`、`data-component="Tooltip"`、自身类名匹配
    `sr-only` / `visually-hidden` / `screen-reader` / `element-invisible` / `cdk-visually-hidden` 或含 `tooltip`
    的子树、扩展自身 UI、`data-ai-translated` 已翻译块、`<pre>` 代码块、媒体元素与交互控件；
    样式层排除 `display:none`、`visibility:hidden/collapse`、`opacity:0`、`font-size < 1px`、透明文字色、
    `clip: rect(0,0,0,0)`、`clip-path: inset(50%)` 与宽高均 `< 4px` 的微尺寸隐藏叶（`display:contents`
    或含元素子节点时不做微盒判定）。这类文本平时靠 `clip`、`1px×1px`、透明或 hover 藏着，一旦被当正文
    翻译就会在控件旁插出带边框的块级译文（实测案例：文档站代码块的「复制代码到剪贴板」按钮）。
    `aria-labelledby` / `aria-describedby` 引用的目标 `id` 在每次建快照时**整树扫描一次**收进 `Set`，
    之后判断只需 O(1) 查表（禁止在鼠标移动/子树遍历里做全文档选择器查询）。
    ⚠️ 已**移除**“绝对/固定定位且尺寸偏小、字数偏少一律排除”的一刀切几何规则：正常可见的悬浮小卡片、
    图注只要不命中上述语义/可见性规则就照常可框可译；真正的 Tooltip 未触发时本就隐藏或带 tooltip 语义。
    ⚠️ 类名子串匹配**只能看元素自身**（`classFlags`），不能沿祖先 `closest`：GitHub 把整个 README 包在
    `.js-snippet-clipboard-copy-unpositioned` 里，祖先匹配会让 README 整块被跳过（已踩过一次）。有测试。
17. **用户文本不得进控制台** — 不要用 `console.log` 打印选中文本/请求体；统一用 `debugLog()`（默认关闭，`chrome.storage.sync.set({debugLog:true})` 开启）。

---

## 配置预设参考

> 数据来源：2026-12-02 各厂商官方文档实测（调研记录见 `docs/model-catalog-2026-12.md`）。
> 三家清单（`TEXT_MODEL_OPTIONS` / `IMAGE_MODEL_OPTIONS` / `PROVIDER_PRESETS`）均在 `config.js`，
> 由 `options.js` 的 `renderModelOptions()` / `renderImageModelOptions()` / `renderPresetChips()` 渲染，
> `options.html` 不再手写 option（两份清单漂移是历史事故来源）。

### TEXT_MODEL_OPTIONS（文本翻译，按 group 分 optgroup）

| 分组 | 模型 ID |
|------|---------|
| DeepSeek | `deepseek-flash`（默认）、`deepseek-v4-pro` |
| 智谱 GLM | `glm-5.3-flash`、`glm-5.3` |
| 月之暗面 Kimi | `kimi-k3.1-pro`、`kimi-k3.1-pro-highspeed` |
| MiniMax | `MiniMax-M3.1-Flash`、`MiniMax-M3` |
| 阶跃星辰 | `step-3.7-flash`、`step-5` |
| 阿里百炼 | `qwen4-max`、`qwen3.8-flash` |
| 字节火山方舟 | `doubao-seed-2-1-pro-260915`、`doubao-seed-2-1-lite-260915` |
| 翻译专用（短文本 4K） | `qwen-mt-plus`、`qwen-mt-flash`、`doubao-seed-translation-250915`、`hunyuan-translation` |
| 聚合平台 | `anthropic/claude-sonnet-5.5`、`google/gemini-4-argon`（OpenRouter）、`claude-sonnet-5-5`、`gemini-3.8-flash`（OpenCode） |
| 其他 | `custom`（任意 OpenAI 兼容，地址手填） |

### IMAGE_MODEL_OPTIONS（图片/多模态翻译）

`deepseek-flash`（默认）、`kimi-k3.1-pro`、`MiniMax-M3.1-Flash`、`qwen3-vl-plus`、`qwen4-max`、
`glm-5.3-flash`、`step-3.7-flash`、`doubao-seed-2-1-lite-260915`、`custom`。

每个预设项都带 `baseUrl`：选中模型时 `options.js` 自动回填 API 地址（避免模型与地址错配的 404）。
OpenAI 不进清单，只做兼容实现（`gpt-*` 等走「自定义模型」）。

### LEGACY_MODEL_MAP（旧模型 ID 一次性迁移）

`config.js` 的 `migrateModelConfig()` 在 `loadConfig()`（后台/侧边栏）与设置页 `renderConfig()` 两处生效：
旧名同供应商 → 换成新 ID；跨供应商或已移除（OpenAI / SiliconFlow 中转）→ 退化为 `custom` 并保留原名；
**迁移绝不改 base URL**（地址是用户 key 的归属）。

### THINKING_MODEL_PATTERNS（10 个正则）

匹配会输出 `reasoning_content` / 内置推理的模型（命中即给 120s 长超时；远程文本默认流式，但 `stream:true` 早已不是思考模型的专属，且可被 `streamOutput:false` 关闭）：
`/deepseek[\.\-\/\s]*(flash|v[3-9])/i`, `/glm[\.\-\/\s]*(4\.[5-9]|5)/i`, `/kimi[\.\-\/\s]*k3/i`,
`/minimax[\.\-\/\s]*m[2-9]/i`, `/qwen(3[\.\-]|4[\.\-])/i`, `/step-[3-9]/i`,
`/doubao-seed-(evolving|[2-9])/i`, `/hunyuan[\.\-\/\s]*(a13b|hy[0-9])/i`,
`/\bo[1-9][\-\s\/]|\bo[1-9]$/i`, `/gpt-[5-9]/i`。

⚠️ 各家新一代模型多为「默认开启思考」，漏判会让请求只给 30s 超时而误判为失败；新增供应商必须同步此表。

### 关闭思考：按厂商分支（`remote-assembly.js`）

| 厂商（`detectProvider`） | 关闭思考参数 |
|--------------------------|--------------|
| `deepseek` / `volcengine` | `thinking: { type: 'disabled' }` |
| `bigmodel` / `moonshot` / `minimax` / `stepfun` | 不可关闭，降档 `reasoning_effort: 'low'` |
| `openrouter` | `reasoning: { effort: 'low' }` |
| `opencode` | `reasoning_effort: 'low'` |
| `hunyuan` | 用户消息前加 `/no_think` 指令 |
| `dashscope` / `siliconflow` / 其它兼容端点 | `enable_thinking: false` |

写错字段不会报错，只会白等超时——改这里必须同步 `tests/remote-assembly.test.js`。

### 超时配置（本地 `BUILTIN_AI_TIMEOUTS` + 后台请求预算）

| 场景 | 超时 |
|------|------|
| LanguageDetector.create | 5s |
| LanguageDetector.detect | 3s |
| Translator.create | 30s |
| Translator.translate | 30s |
| availability 检查 | 5s |
| 远程 API（普通） | 30s |
| 远程 API（思考模型） | 120s |
| 图片翻译 API | 60s |

### 右键菜单 (7 项)

| ID | 菜单标题 | 行为 |
|----|---------|------|
| `translate-page` | 🌐 选区翻译 | → `trigger-page-translate` |
| `translate-page-all` | 📄 翻译整页 | → `trigger-page-translate-all`（PDF viewer 中点击静默忽略） |
| `revert-page-translate` | ↩️ 还原整页翻译 | → `revert-page-translate`（移除页面全部翻译块） |
| `translate-selection` | 📝 翻译选中内容 | → `trigger-translation` |
| `translate-image` | 🖼️ 图片选区翻译 | → `trigger-image-translate` |
| `open-pdf-translator` | 📄 用 PDF 翻译器打开 | `openPdfViewer(url)` |
| `pdf-toggle-watermark` | 🔒 PDF 去水印 | → `toggle-watermark`（仅 pdf-viewer.html 生效） |

---

## 修改指南

### 新增 storage 配置项步骤

1. `config.js` 的 `DEFAULT_CONFIG` 添加默认值（唯一默认值来源，其余位置只同步文字）
2. `options.html` 添加 UI 控件（涉及隐私的开关同时加内联说明）
3. `options.js` 的 `loadSettings()`/`saveSettings()`/`resetSettings()` 与保存白名单同步更新
4. `content.js` 的 `loadUIConfig()` 和 `chrome.storage.onChanged` 监听器同步更新（如果 UI 相关）
5. 有关联行为则在 `background.js` 的 `handleTranslation`/`handleImageTranslation` 中读取
6. 更新本文档的「配置存储键清单」与键数量

### 新增消息 Action 步骤

1. 选择发送方和接收方，确定普通页/扩展页通信方式
2. 一次性消息：`background.js` 的 `chrome.runtime.onMessage` 添加 case
3. content script 的 `chrome.runtime.onMessage` 添加 handler——扩展页广播核对用 `MessageUtils.handleTabMessage`，不要手写 `tabs.getCurrent`
4. 流式消息：走 `StreamChannel`（端口 `type` 枚举 + 客户端 `request()`/`onDelta`），不要另开一条长连接，也不要退化成「每片一条 sendMessage」
5. 如果新增 content script 消息接收，确保 `sendTabTrigger()` 正确处理
6. 更新本文档「消息协议」的一次性表与长连接表

---

## Agent skills

### Issue tracker

规格与任务发布在 GitHub Issues（gh CLI 操作）。见 `docs/agents/issue-tracker.md`。

### Triage labels

五个角色标签：`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`。见 `docs/agents/triage-labels.md`。

### Domain docs

single-context 布局——仓库根 `CONTEXT.md` + `docs/adr/`，缺失时静默跳过。见 `docs/agents/domain.md`。
