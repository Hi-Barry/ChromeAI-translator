# ChromeAI-translator Knowledge Base

**Generated:** 2026-07-09T00:00:00+08:00
**Commit:** `main`
**Branch:** `main`

## Overview

Chrome Extension (MV3) for bilingual translation. Two transport modes: Chrome built-in offline AI (TranslateKit) and remote LLM (OpenAI-compatible API). No frameworks, no build step — vanilla JS.

## Structure

```
./
├── config.js              # Shared config: defaults, lang maps, error msgs, helpers
├── background.js          # Service Worker: translation dispatch, API calls, shortcuts, PDF intercept
├── content.js             # Content script: text selection, LRU cache, popup UI
├── page-translate.js      # Zone-select / full-page translation engine
├── page-translate.css     # Full-page translation styles
├── options.html+js+css    # Settings page
├── translator-popup.css   # Translation popup styles
├── pdf-viewer.html        # PDF.js viewer UI
├── pdf-viewer-init.js     # PDF viewer bootstrap + URL interception + file open
├── pdf-polyfill.js        # Math.sumPrecise polyfill for older Chrome
├── manifest.json          # Extension manifest V3
├── icons/                 # PNG icons (16/48/128) + generator tool
└── .github/workflows/     # Release workflow (CRX packaging)
```

~20 source files, ~2900 lines. Everything at root level.

## File Changes
- `page-translate.js` (+599 lines): Full-page translation engine with DOM engine, translation pipeline, FAB UI, Map + IndexedDB 两级缓存, hide/show toggle
- `page-translate.css` (+160 lines): Translation row styles, progress bar, FAB button, menu styles
- `config.js`: Added `showPageTranslateFab: false` to DEFAULT_CONFIG
- `options.html` / `options.js`: Added "显示全文翻译悬浮按钮" checkbox
- `background.js`: Added right-click context menu "🌐 翻译此页" + `contextMenus` permission
- `manifest.json`: Injected `page-translate.js` + `page-translate.css`, added `contextMenus` permission
- `page-translate.js` (rewritten, 553 lines): Stage 1 — replaced full-page translate with zone-select picker mode (`enterPickerMode`, hover highlight, click-to-translate single block, per-block cancel ×); draggable FAB
- `page-translate.css` (updated, 141 lines): Stage 1 — picker overlay, hover highlight, per-block translation cancel button styles
- `content.js` (752 lines): Stage 2 — popup draggable anywhere + 8-edge/corner resize handles; geometry persisted to `chrome.storage.sync` (`popupPos`/`popupWidth`/`popupHeight`)
- `pdf-viewer.html` (new, ~1216 lines): Stage 3 (updated) — PDF.js v6.1.200 官方完整 Viewer UI（侧边栏/搜索/缩放/翻页/工具栏），从官方 viewer.html 复制并修改资源路径 + 注入 content.js；原生支持 `?file=` 参数
- `vendor/pdfjs/build/` (pdf.mjs + pdf.worker.mjs + pdf.sandbox.mjs, ~3.2MB): PDF.js v6.1.200 核心库 + worker + sandbox
- `vendor/pdfjs/web/` (viewer.mjs + viewer.css + images/ + wasm/, ~2.5MB): PDF.js v6.1.200 Viewer 应用 + 样式 + 图标 + WASM 模块（JBIG2/OpenJPEG/QCMS/QuickJS）
- `background.js`: Stage 3 — `chrome.tabs.onUpdated` auto-redirect `.pdf` URLs to `pdf-viewer.html` (gated by `autoInterceptPdf`); context menu "用 PDF 翻译器打开"
- `manifest.json`: Stage 3 (updated) — `web_accessible_resources` for `vendor/pdfjs/build/*` + `vendor/pdfjs/web/*` + `pdf-viewer.html`; CSP 支持 `wasm-unsafe-eval` + `worker-src blob:` + `connect-src *`
- `config.js`: Stages 2-3 — added `fabPos`/`popupPos`/`popupWidth`/`popupHeight`/`autoInterceptPdf` defaults
- `options.html` / `options.js`: Stages 2-3 — FAB toggle, PDF auto-intercept toggle, popup height slider, geometry reset
- `pdf-viewer-init.js`: 修复 PDF.js viewer 从 chrome-extension 源加载 `file://` / 跨源 URL 时的 `file origin does not match viewer's` 错误；在 viewer 初始化前截获 `?file=` 参数，fetch 二进制后通过 `PDFViewerApplication.open({ data, originalUrl })` 打开，并设置 `disablePreferences: true` 消除 AppOptions 警告
- `content.js` / `translator-popup.css`: 在弹窗顶部新增 `translator-header` 拖拽条，把 pin/复制按钮移入 header；点击 header 可拖动弹窗，点击译文区仍可选择文本
- `background.js`: 新增 `chrome.webNavigation.onBeforeNavigate` PDF 拦截；`looksLikePdf()` 支持 `file:` 协议；`webRequest.onHeadersReceived` filter 增加 `file://*/*`
- `manifest.json`: 新增 `webNavigation` permission、`file://*/*` host permission
- `pdf-viewer-init.js`: 本地 `file://` PDF 改为直接 `PDFViewerApplication.open({ url })` 走 range 分块加载；改进文件权限错误提示
- `options.html`: PDF 自动拦截开关下增加本地文件权限提示
- `pdf-polyfill.js` (new): 为旧版 Chrome 提供 `Math.sumPrecise` polyfill
- `vendor/pdfjs/build/pdf.worker.polyfill.mjs` (new): worker 入口 wrapper，先注入 polyfill 再加载真正 worker
- `vendor/pdfjs/build/pdf.sandbox.polyfill.mjs` (new): sandbox 入口 wrapper，先注入 polyfill 再加载真正 sandbox

## Where to Look

| Task | File | Notes |
|------|------|-------|
| Translation flow (routing) | [background.js](background.js:599) | `handleTranslation()` dispatches LOCAL vs REMOTE |
| Built-in AI translate logic | [background.js](background.js:359) | `injectBuiltInTranslate()` — runs in page MAIN world |
| Remote LLM API call | [background.js](background.js:115) | `translateWithAPI()` — OpenAI-compatible, streaming for thinking models |
| Text selection + popup | [content.js](content.js:363) | `handleMouseUp()` triggers translation |
| LRU translation cache | [content.js](content.js:28) | Map with max 100 entries, keyed by text+mode |
| Config defaults + lang maps | [config.js](config.js:27) | `DEFAULT_CONFIG`, `BUILTIN_AI_LANG_MAP` |
| Translation mode logic | [config.js](config.js:161) | `getEffectiveMode()` — auto-downgrade to LOCAL when no API key |
| Settings page | [options.js](options.js) | Save/load, test connection, lang pack status |
| Full-page translation | [page-translate.js](page-translate.js:1) | DOM engine, FAB UI, toggleTranslate, Map + IndexedDB cache |
| Communication protocol | [background.js](background.js:573) | `chrome.runtime.onMessage` — action: 'translate' / 'testConnection' |
| 选区翻译引擎 | [page-translate.js](page-translate.js:1) | picker 模式、`enterPickerMode`、单块翻译 |
| FAB 拖动 | [page-translate.js](page-translate.js:424) `createFAB` | 位移<5px 判点击，位置存 `fabPos` |
| 弹窗拖动+缩放 | [content.js](content.js:164) `handlePopupMouseDown` / [translator-popup.css](translator-popup.css:253) `.translator-header` | 顶部拖拽条移动，8 handle 缩放，几何存 `popupPos`/`popupWidth`/`popupHeight` |
| PDF 查看器 | [pdf-viewer.html](pdf-viewer.html:1) / [pdf-viewer-init.js](pdf-viewer-init.js:1) | PDF.js v6.1.200 官方完整 Viewer UI；网络 PDF fetch 二进制后通过 `PDFViewerApplication.open({ data, originalUrl })` 加载；本地 PDF 直接 `open({ url })` 走 range 分块加载 |
| PDF 自动拦截 | [background.js](background.js:672) `tabs.onUpdated` / `webNavigation.onBeforeNavigate` / `webRequest.onHeadersReceived` | 按 `.pdf` 后缀、导航前、MIME type 三重拦截，`autoInterceptPdf` 开关 |
| 本地 PDF 权限检查 | [pdf-viewer-init.js](pdf-viewer-init.js:90) `openLocalPdf` | 检查 `chrome.extension.isAllowedFileSchemeAccess`，无权限时显示引导错误 |
| Math.sumPrecise polyfill | [pdf-polyfill.js](pdf-polyfill.js:1) / [pdf.worker.polyfill.mjs](vendor/pdfjs/build/pdf.worker.polyfill.mjs:1) | 旧版 Chrome 兼容性，主线程 + worker + sandbox 三处注入 |

## Conventions

- **Global config pattern**: No ES modules. Config exported as `window.*` globals in [config.js](config.js:195). Imported in service worker via `importScripts('config.js')`.
- **Translation modes**: `TRANSLATION_MODE.LOCAL` (offline AI) / `TRANSLATION_MODE.REMOTE` (LLM API). Modes defined as const object in [config.js:7](config.js:7).
- **MAIN world injection**: Built-in AI translation runs via `chrome.scripting.executeScript(world: 'MAIN')` because `window.Translator` only exists in page main world. The injected function ([background.js:359](background.js:359)) must be fully self-contained — no closures, no extension API references.
- **Cache key**: Translation cache keys include translation mode (`text|mode`) to prevent LOCAL/REMOTE cache pollution ([content.js:38](content.js:38)).
- **Two-tier cache**: Full-page translation uses Map (in-memory, fastest) + IndexedDB (persistent, survives refresh). Check order: Map → IndexedDB → API ([page-translate.js](page-translate.js:23)).
- **Streaming**: Thinking models (DeepSeek-R1, Qwen3, etc.) use SSE streaming ([background.js:27](background.js:27)) to avoid timeout from large `reasoning_content`.
- **Retry**: Remote API failures get max 2 retries with 1s backoff ([background.js:197](background.js:197)). Non-retriable: HTTP errors (400+), abort errors.
- **选区翻译**：FAB 单击/快捷键/右键 → 进选取模式（hover 高亮→click 翻译单块）；Esc/空白/选完即退出；每段译文右上 × 取消。
- **拖动 vs 点击**：FAB 和弹窗用位移 < 5px 且时长 < 300ms 判定点击，否则拖动；位置存 `chrome.storage.sync`。
- **8 handle 缩放**：`data-edge` 为 `n/s/e/w/ne/nw/se/sw`，按 edge 调对应维度。

## Anti-Patterns

- **No ES modules**: Chrome MV3 extension limitation. `export`/`import` will break. Use `importScripts()` in service worker, `<script src>` in HTML, and `window.*` globals.
- **No Google Translate API**: Removed in v1.4.0. The only translation paths are built-in AI and LLM remote.
- **Serialization boundary**: Functions passed to `chrome.scripting.executeScript` are serialized via structured clone. Never reference variables from closure scope ([background.js:359](background.js:359) is the template).
- **No user gesture check**: `Translator.create()` requires user activation gesture in some Chrome versions. Handle `NotAllowedError` gracefully.
- **PDF 不支持全文/选区翻译**：PDF 文本层 DOM 与普通页不同，picker 的 `closest()` 不适用；只支持选文翻译弹窗。

## Commands

```bash
# No build step — just load the unpacked extension in chrome://extensions
# Release:
git tag v<version>
git push origin v<version>   # triggers .github/workflows/release.yml (CRX packaging)
```

## Notes

- `Translator.create()` with `sourceLanguage: 'en'` is **required** in Chrome 138+ (was optional earlier). Source in [background.js:447](background.js:447).
- Timeouts: Translator create 30s, translate 30s, remote API 30s (60s for thinking models). Configurable via `BUILTIN_AI_TIMEOUTS` in [config.js:80](config.js:80).
- Language code mapping lives in [config.js:14](config.js:14) (`BUILTIN_AI_LANG_MAP`). BCP 47 short codes internally.
- API key auto-downgrade: If user selects REMOTE mode but no key set, `getEffectiveMode()` returns LOCAL ([config.js:172](config.js:172)).
- PDF 查看器加载本地 `file://` PDF 时，需要用户在 `chrome://extensions` 中为本扩展开启“允许访问文件网址”权限；本地 PDF 直接通过 `PDFViewerApplication.open({ url })` 加载，由 PDF.js 使用 range 请求分块渲染，避免大文件一次性读取导致内存问题。
