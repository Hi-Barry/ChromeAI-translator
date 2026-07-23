# Repository Guidelines

> 自动生成于 2026-07-22。Chrome 扩展 (MV3) 双语翻译助手。

---

## 项目概述

**AI翻译助手** — 一个 Chrome Manifest V3 扩展，提供两种翻译模式：

- **本地离线 AI**：基于 Chrome 内置的 TranslateKit API (`window.Translator` / `window.ai.translator`)，无需网络。
- **远程 LLM API**：兼容 OpenAI 的任意 API（GPT、DeepSeek、Moonshot、Qwen、SiliconFlow 等），支持思考模式流式输出。

纯原生 JS，零构建步骤，无任何 npm 依赖。PDF.js v6.1.200（手动 vendored）实现 PDF 查看与翻译。

---

## 架构与数据流

### 文件连接图

```
manifest.json
 ├── background.js (Service Worker)
 │    ├── chrome.runtime.onMessage ← 所有 content script
 │    ├── chrome.tabs.sendMessage → 普通页 content script
 │    ├── chrome.runtime.sendMessage → 扩展页 (PDF viewer)
 │    ├── chrome.scripting.executeScript → MAIN world 注入离线 AI
 │    ├── chrome.webNavigation / webRequest / tabs.onUpdated — PDF 三重拦截
 │    └── chrome.contextMenus / chrome.commands — 右键菜单 + 快捷键
 │
 ├── config.js — 共享配置枢纽，通过 window.* 全局导出
 │    ├── content_scripts[0] 中在 content.js 前加载
 │    ├── background.js 用 importScripts(chrome.runtime.getURL('config.js')) 加载
 │    └── options.html 用 <script> 加载
 │
 ├── content.js (注入所有页) — 文本选择弹窗翻译
 │    ├── chrome.runtime.onMessage('trigger-translation')
 │    ├── window.__aiTranslatorShow* — 供 image-translate.js 调弹窗
 │    └── LRU Map 缓存 (max 100)
 │
 ├── page-translate.js (注入所有页) — 区块选区翻译 (FAB+Picker)
 │    ├── chrome.runtime.sendMessage → background 翻译请求
 │    └── Map + IndexedDB 两级缓存
 │
 ├── image-translate.js (注入所有页) — 截图 OCR 翻译
 │    ├── chrome.runtime.sendMessage({action:'translate-image'|'capture-tab'})
 │    └── CustomEvent('ai-translator:*') ↔ page-translate.js 通信
 │
 ├── options.html+js — 设置页
 │    └── chrome.storage.sync CRUD
 │
 └── pdf-viewer.html+init.js — PDF.js 完整 Viewer
      └── 通过 <script> 直接加载 content.js 等（非 content_scripts）
```

### 消息协议

所有消息格式：`{ action: string, ...payload }`。响应格式：`{ success: boolean, ...result }` 或 `{ success: false, error: string }`。

| Action | 发送方 → 接收方 | 用途 |
|--------|----------------|------|
| `translate` | content/page-translate → background | 翻译文本 |
| `translate-image` | image-translate → background | 多模态图片翻译 |
| `capture-tab` | image-translate → background | 截取视口 |
| `testConnection` | options → background | 测试 API 连通性 |
| `trigger-translation` | background → content | 选中文本翻译 |
| `trigger-page-translate` | background → page-translate | 进入选区翻译模式 |
| `trigger-image-translate` | background → image-translate | 进入图片选区模式 |
| `clear-page-translate-cache` | options → page-translate | 清除 FAB 缓存 |

**关键通信细节**：

- **普通页 vs 扩展页**：`sendTabTrigger()` 检测 `tab.url.startsWith('chrome-extension://')`，普通页用 `chrome.tabs.sendMessage`，扩展页用 `chrome.runtime.sendMessage`（广播，接收方用 `chrome.tabs.getCurrent()` 核对 `_targetTabId`）。
- **content.js ↔ image-translate.js**：两种机制并用 — `window.__aiTranslatorShowImagePopup/Error/Loading` 直接调用 + `CustomEvent` 事件监听。
- **config.js 三重加载**：service worker 用 `importScripts`，options 用 `<script>`，content script 在 manifest 中声明。确保所有修改兼容三种上下文。

### 翻译管道

```
用户操作 → trigger
  ├── 选文本 → content.js → cache? → chrome.runtime.sendMessage → background
  │     ├── getEffectiveMode() → LOCAL → chrome.scripting.executeScript(MAIN world)
  │     └── → REMOTE → fetch(OpenAI API) 流式/非流式
  │
  ├── FAB/快捷键 → page-translate.js → Picker Mode
  │     └── click block → Map→IndexedDB→API → insertTranslation()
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
| `./` | 所有源文件在根目录（~20 文件，~2900 行），无 src/ 分层 |
| `icons/` | PNG 图标 (16/48/128) + HTML5 Canvas 生成器 |
| `vendor/pdfjs/` | PDF.js v6.1.200 手动 vendored（build/ + web/ + wasm/） |
| `docs/superpowers/plans/` | 分阶段实现计划（1934 行，极详细） |
| `docs/superpowers/specs/` | 设计规范文档 |
| `.github/workflows/` | CRX 发布工作流 |

---

## 开发命令

```bash
# 无构建步骤 — 直接在 chrome://extensions 加载解压目录
# 需开启两个 chrome://flags:
#   chrome://flags/#translation-api
#   chrome://flags/#optimization-guide-on-device-model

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

### 异步模式

- **优先 async/await**：几乎所有异步函数使用 `async function` + `await`。
- **Promise 包装**：`chrome.scripting.executeScript` 等回调式 API 用 `new Promise` 包装。
- **定时器**：`setTimeout` 实现超时 (AbortController)、防抖 (200ms)、加载提示延迟 (8s)。
- **streaming SSE**：`translateWithStreaming()` 手动解析 `data:` 行，支持思考模型 `reasoning_content` 过滤。

### 错误处理

- **try/catch 包裹所有 async 操作**，参考 `translateWithAPI`、`loadConfig`。
- **`getFriendlyErrorMessage()`** 按 HTTP 状态码 → 错误名 → 原始消息 三级降级。
- **`formatDiagnosticError()`** 生成多层诊断（技术原因 + 可能原因 + 建议）。
- **重试**：非流式请求最多 2 次重试（1s 间隔），HTTP 4xx/abort 不重试。

### 存储策略

- **`chrome.storage.sync`**：所有用户配置（约 22 个键）。`get(DEFAULT_CONFIG)` 自动合并默认值。
- **无 `chrome.storage.local`**。
- **实时同步**：`chrome.storage.onChanged` 监听在 content.js 和 options.js 中都有。
- **内存 LRU Cache**：content.js 中 `Map` (100 条)，键为 `"text|mode"` 防止本地/远程污染。
- **IndexedDB**：page-translate.js 中持久化翻译缓存（库名 `ChromeAITranslateCache`，表 `translations`）。
- 查询路径：Map → IndexedDB → API。写路径：API → Map + DOM 插入 + IndexedDB（fire-and-forget）。

### DOM 操作约定

这是项目中**最重要的一组模式**，违反其中一个就会在 PDF viewer 中断：

1. **挂载点**：弹窗、FAB、遮罩层全部挂到 `document.documentElement`（不是 `document.body`），避开 PDF.js `#outerContainer` 的独立 stacking context。
2. **z-index 强制**：`element.style.setProperty('z-index', '2147483647', 'important')`（32-bit int 最大值）。
3. **Capture 阶段事件**：`addEventListener(type, handler, true)`（第三个参数 `true`），避免 PDF.js 在 bubble 阶段 `stopPropagation` 拦截。
4. **`setProperty` 而非 HTML style**：遵守 CSP `style-src 'self'`。
5. **XSS 防护**：`safeFormatText()` 转义 `&<>`，换行/空格转 HTML 后使用 `innerHTML`。

### 通信模式

- **content script 间通信**：同一声明组（`page-translate.js` + `image-translate.js`）通过 `window.dispatchEvent(new CustomEvent(...))` 和 `window.__*` 全局函数。
- **content ↔ background**：`chrome.runtime.sendMessage` + `onMessage`，异步响应通过 `return true` 保持通道。
- **发送方自动适配**：`sendTabTrigger()` 封装了普通页 → `tabs.sendMessage`、扩展页 → `runtime.sendMessage` 广播的分支逻辑。

### MAIN world 注入约束

`injectBuiltInTranslate()` 被 `chrome.scripting.executeScript({world:'MAIN'})` 序列化注入，必须**完全自包含**：

- 不能引用外部变量或 Chrome API（除 `console`）
- 超时常量在函数内部重新定义（重复 config.js 的值）
- 兼容新旧 API 命名空间：`window.Translator` / `window.ai.translator`、`window.LanguageDetector` / `window.ai.languageDetector`
- `Translator.create({sourceLanguage:'en'})` 在 Chrome 138+ 是**必填**参数

### CSS 约束

- **注入页面的 CSS**：使用 `!important` + `z-index: 2147483647` 避免被宿主页面覆盖。
- **设置页自身的 CSS**（options.css）：不使用 `!important`，使用 CSS 变量体系 `--primary`, `--accent` 等。
- **CSP 要求**：manifest 中 `script-src 'self' 'wasm-unsafe-eval'`，pdf-viewer.html 额外允许 `worker-src blob:`。

### 状态管理

| 作用域 | 状态 | 位置 |
|--------|------|------|
| Service Worker | 无持久状态，每次请求重新 `loadConfig()` | background.js |
| Service Worker | `recentRedirects` Map（PDF 去重，5s 窗口，内存） | background.js |
| content.js IIFE 闭包 | `selectedText`, `currentPopup`, `userConfig`, `translationCache` 等 ~15 个变量 | content.js |
| page-translate.js IIFE 闭包 | `pickerActive`, `currentPick`, `fabDismissed`, `translationCache`, `_db` 等 | page-translate.js |
| image-translate.js IIFE 闭包 | `pickerActive`, `isDragging` 等 | image-translate.js |
| 持久化配置 | `chrome.storage.sync`（22 个键） | 全局 |

---

## 重要文件速查

| 文件 | 行数 | 核心职责 |
|------|------|----------|
| `config.js` | ~240 | 唯一配置枢纽：默认值、语言映射、错误消息、超时、工具函数 |
| `manifest.json` | 68 | MV3 清单：权限、content_scripts、background、快捷键 |
| `background.js` | ~1150 | Service Worker：翻译路由/执行/流式、PDF 拦截、右键菜单 |
| `content.js` | ~1060 | Content Script：文本选择弹窗、LRU 缓存、CSS 适配、拖动/缩放 |
| `page-translate.js` | ~820 | 区块翻译引擎：Picker Mode、FAB、Map+IndexedDB 缓存 |
| `image-translate.js` | ~660 | 截图 OCR 翻译：PDF canvas/ captureVisibleTab/ 页面元素三种截图 |
| `options.js` | ~490 | 设置页：配置 CRUD、语言包检测、API 测试、UI 绑定 |
| `options.html` | ~240 | 设置页 HTML：两列卡片布局，5 个配置分区 |
| `translator-popup.css` | ~305 | 弹窗样式：极简圆角、Flex、8 边/角 resize handle |
| `page-translate.css` | ~340 | 区块翻译样式：FAB、高亮框、翻译块 |
| `pdf-viewer.html` | ~1230 | PDF.js 完整 Viewer UI（修改自官方 viewer.html） |
| `pdf-viewer-init.js` | ~160 | 初始化：拦截 `?file=`、配置 Worker/路径、加载 PDF、权限检查 |
| `pdf-polyfill.js` | ~30 | `Math.sumPrecise` polyfill（Kahan 求和） |
| `vendor/pdfjs/build/pdf.mjs` | ~28K | PDF.js 核心库 v6.1.200 |
| `vendor/pdfjs/web/viewer.mjs` | ~19K | PDF.js Viewer 应用 UI |
| `docs/superpowers/plans/*.md` | ~1934 | 三阶段实现计划（实现时的首要参考） |
| `docs/superpowers/specs/*.md` | ~300 | 三阶段设计规范 |

### 配置存储键清单 (chrome.storage.sync)

文本翻译：`translationMode`, `apiKey`, `apiBaseUrl`, `model`, `customModel`, `targetLanguage`, `systemPrompt`, `disableThinking`
图片翻译：`imageApiKey`, `imageApiBaseUrl`, `imageModel`, `imageCustomModel`, `imageSystemPrompt`
UI 偏好：`fontSize`, `popupWidth`, `popupHeight`, `popupBorderColor`, `popupBorderWidth`
功能开关：`showPageTranslateFab`, `autoInterceptPdf`
位置持久化：`fabPos`, `popupPos`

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
| **PDF 库** | PDF.js v6.1.200（vendored 于 `vendor/pdfjs/`） |
| **CI** | GitHub Actions（仅 release CRX 打包） |
| **存储** | `chrome.storage.sync` + IndexedDB |

---

## 测试与 QA

- **无测试框架**。项目中没有任何测试文件。
- **验证方式**：手动加载解压扩展至 `chrome://extensions`，在实际页面中测试。
- **已知边界条件**（新增功能时必检）：
  - PDF viewer 中所有 UI 元素必须挂 `documentElement` + capture 事件 + `setProperty('z-index', ...)`。
  - `chrome.scripting.executeScript` 的函数必须自包含。
  - 新 storage 字段需要同步更新 `DEFAULT_CONFIG`、`loadUIConfig`、`chrome.storage.onChanged` 监听器。
  - 图片翻译和文本翻译使用独立的 API 配置，互不影响。
  - `chrome.storage.sync` 有写入频率限制（1800次/小时，120次/分钟），拖拽场景每次 mouseup 都会写入。

### 已知反模式与陷阱

1. **MV3 禁止 ES 模块** — `export`/`import` 会直接崩溃。用 `window.*` 全局 + `importScripts()`。
2. **`injectBuiltInTranslate` 自包含约束** — 不能引用任何外部变量或 Chrome API。
3. **PDF viewer 不支持选区/全文翻译** — PDF.js 将内容渲染为 canvas，DOM 不可选。
4. **`getEffectiveMode()` 不验证 API Key 有效性** — 仅检查空字符串，过期 key 不会触发降级。
5. **`splitSentences` 仅匹配英文句末标点** — 中文文本不会切分，整句翻译。
6. **`_targetTabId` 广播机制** — 只在 chrome-extension:// 页面有效，新增扩展页需同样处理。
7. **chrome.storage.sync 写入配额** — 高频拖拽可能超限。
8. **代码中没有测试** — 手工验证，改动后务必手动测试所有翻译路径。

---

## 配置预设参考

### IMAGE_MODEL_OPTIONS (8 个预设)

```js
[
  'kimi-k2.6',             // Kimi
  'MiniMax-M2.5',          // MiniMax
  'Qwen/Qwen-VL-Plus',     // Qwen
  'glm-4v-plus',           // 智谱
  'gpt-4o',                // OpenAI
  'gemini-2.0-flash-exp',  // Google
  'claude-sonnet-4-20250514', // Anthropic
  'custom',                // 自定义
]
```

### THINKING_MODEL_PATTERNS (7 个正则)

匹配会输出 `reasoning_content` 的推理模型：
`/deepseek-reasoner/i`, `/deepseek-r1/i`, `/DeepSeek-R1/i`, `/qwq/i`, `/QwQ/i`, `/thinking/i`, `/claude-sonnet-4-thinking/i`。

### 超时配置 (BUILTIN_AI_TIMEOUTS)

| 场景 | 超时 |
|------|------|
| Translator.create | 30s |
| Translator.translate | 30s |
| 语言检测 | 10s |
| availability 检查 | 5s |
| 远程 API（普通） | 30s |
| 远程 API（思考模型流式） | 120s |
| 图片翻译 API | 60s |

---

## 修改指南

### 新增 storage 配置项步骤

1. `config.js` 的 `DEFAULT_CONFIG` 添加默认值
2. `options.html` 添加 UI 控件
3. `options.js` 的 `loadSettings()`/`saveSettings()`/`resetSettings()` 同步更新
4. `content.js` 的 `loadUIConfig()` 和 `chrome.storage.onChanged` 监听器同步更新（如果 UI 相关）
5. 有关联行为则在 `background.js` 的 `handleTranslation`/`handleImageTranslation` 中读取

### 新增消息 Action 步骤

1. 选择发送方和接收方，确定普通页/扩展页通信方式
2. `background.js` 的 `chrome.runtime.onMessage` 添加 case
3. content script 的 `chrome.runtime.onMessage` 添加 handler
4. 如果新增 content script 消息接收，确保 `sendTabTrigger()` 正确处理
5. 更新本文档的消息协议表
