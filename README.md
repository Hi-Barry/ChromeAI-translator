# AI Translator Helper

A Chrome extension for translating text on web pages and PDFs. Runs on Manifest V3, plain JS, no build step.

Supports two backends: Chrome's built-in on-device AI (TranslateKit API) or any OpenAI-compatible remote API.

[中文说明](docs/README.zh-CN.md)

## Install

### From Chrome Web Store

https://chromewebstore.google.com/detail/occjdmfnginfhpnojdjkjaiakfakonkk

### From source (dev)

```
chrome://extensions → Developer mode → Load unpacked → pick this directory
```

If you want the offline AI mode, also enable:
- `chrome://flags/#translation-api` → Enabled
- `chrome://flags/#language-detection-api` → Enabled

## What it does

- Select text on any page → translation popup shows up automatically
- `Alt+Shift+T` enters region-picker mode (hover a block, click it to translate); `Alt+Shift+I` enters image-region mode; `Esc` cancels
- Right-click → translate page, selected text, or images
- FAB (floating action button) opens a 3-item menu: translate whole page / text region / image region (whole-page item is hidden inside the PDF viewer; drag to move, × to hide)
- PDF files: opens in a built-in PDF viewer with translation support
- Side panel (chrome sidePanel API): type or paste text to translate, view history
- Streaming output (remote): translations grow word by word in the popup and side panel; thinking models show "Thinking · Ns" instead of dumping their reasoning. If a third-party proxy rejects `stream`, turn it off in Options → 流式输出
- Pre-translation (remote only): short text (≤100 code points) is translated as soon as the selection icon appears, and up to 3 short blocks on the first screen (viewport) are prefetched when region-picker mode starts — clicking later is instant

## Translation backends

| Mode | Internet | API Key | Notes |
|------|----------|---------|-------|
| On-device AI | download once | not needed | Chrome TranslateKit, local only |
| Remote LLM | yes | required | OpenAI-compatible APIs |

No key configured = falls back to offline mode automatically.

### Privacy in remote mode

Turning on pre-translation means the extension sends short text you have **not clicked yet** to the translation API: up to 100 code points under the selection icon, plus up to 3 short blocks on the first screen (viewport) when you enter region-picker mode. Prefetched results stay **in memory only** — they are written to the extension's on-disk cache only after you actually click (or otherwise translate) that text. You can turn pre-translation off in Options; the toggle shows the same note inline.

Local (on-device) mode never prefetches: each call rebuilds the translator instance, so prefetching would only make cold starts slower.

## PDF viewer

Powered by PDF.js v6.5.438 (bundled). All cmaps, standard fonts and ICC profiles are local, no CDN.

- Intercepts `.pdf` URLs and `Content-Type: application/pdf`
- Drag-and-drop local PDF files (requires "Allow access to file URLs" in chrome://extensions)
- Watermark removal toggle: right-click → "Toggle PDF Watermark"
- PDF translation uses the same backend as page translation

## Configuration

Options page covers:
- Translation mode (offline / remote)
- API key, base URL, model selection
- Target language, system prompt
- UI: font size, popup size, border color/width
- Auto-intercept PDF toggle
- Image translation (separate API config for OCR/multimodal models)
- Streaming output toggle (default on; escape hatch for proxies that reject `stream`)
- Pre-translation toggle (remote only, default on; privacy note shown inline)

## Project files

```
├── manifest.json
├── config.js               shared config & helpers (incl. debugLog switch)
├── background.js           service worker
├── content.js              selection listener, popup, cache
├── page-translate.js       block / whole-page translation engine (FAB + picker)
├── page-translate.css
├── translator-popup.css
├── toast.js                shared toast (single implementation)
├── options.html/js/css     settings page
├── pdf-viewer.html         PDF viewer entry
├── pdf-viewer-init.js      PDF viewer ↔ extension bridge
├── pdf-polyfill.js         Math.sumPrecise polyfill for old Chrome
├── sidepanel.html/js/css   side panel
├── image-translate.js      OCR / image translation
├── tests/                  node --test source-level + pure-logic tests
├── icons/
├── vendor/pdfjs/           PDF.js v6.5.438 (cmaps, fonts, wasm, iccs)
```

## License

MIT

## Testing

```bash
# 纯逻辑单测（零依赖，Node ≥ 20）
node --test

# 浏览器冒烟测试：真实 Chrome 装载扩展 → 内容脚本注入 → 选区翻译（内置 mock，无需 API Key）
node scripts/e2e/smoke.mjs
```

冒烟测试使用 Node 内置 `fetch`/`WebSocket` 直连 CDP，不需要任何 npm 依赖；`CHROME_PATH` 可指定浏览器路径，`--headed` 打开可见窗口排查问题。退出码 0 表示全部断言通过。
