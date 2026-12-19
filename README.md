# AI Translator Helper

A Chrome extension for translating text on web pages and PDFs. Runs on Manifest V3, plain JS, no build step.

Supports two backends: Chrome's built-in on-device AI (TranslateKit API) or any OpenAI-compatible remote API.

[中文说明](docs/README.zh-CN.md)

<p align="center"><strong>Four core features:</strong> Region translation (选区翻译) · Selected-text translation (划词翻译) · Full-page translation (全文翻译) · PDF translation (PDF 翻译)</p>

## Core features

### 1. Region translation (选区翻译) — flagship

<p align="center">
  <img src="docs/assets/demos/region.gif" width="900" alt="Region translation: from the floating 译 menu choose 文本选区翻译, hover a paragraph until the whole block is highlighted, click it, and a Chinese translation is inserted below the paragraph; the rest of the page and the inline code stay unchanged.">
</p>

Click the floating **译** button → **文本选区翻译**, hover the block you want, and click it. The whole block is translated and inserted below the original — the rest of the page, including inline code, stays untouched. This is **not** the text-selection popup: you pick a region instead of dragging over text.

### 2. Selected-text translation (划词翻译)

<img src="docs/assets/demos/selection.gif" width="880" alt="Selected-text translation: drag-select a paragraph, click the translate badge, read the streaming translation in the popup, copy it, then select a second paragraph while the popup stays open and the translation updates in place.">

Drag-select text on any page → a translate badge appears → click it for a popup with the original text and a streaming translation. Keep the popup open and select another passage; the translation updates in place. Copy, pin, or retranslate from the header.

### 3. Full-page translation (全文翻译)

<img src="docs/assets/demos/page-translate.gif" width="880" alt="Full-page translation: choose 翻译整页 from the floating 译 menu, watch headings, body text and lists get translated block by block, scroll through the result, then restore the original from the context menu.">

Choose **译** → **翻译整页** to translate every text block on the page — headings, body text, lists and footer. Translations are inserted below their originals as they arrive. Right-click → **还原整页翻译** restores the original page.

### 4. PDF translation (PDF 翻译)

<img src="docs/assets/demos/pdf.gif" width="880" alt="PDF translation: a PDF opens in the built-in viewer, a right-click removes its watermark, 翻译本页 translates it into paragraph-level overlays, and clicking an overlay compares it with the original.">

Open any PDF in the built-in viewer, remove its light watermark if needed, then choose **译** → **翻译本页**. Translations appear as paragraph-level overlays; click one to compare with the original.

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

## More capabilities

- **Image & scanned-document translation**: `Alt+Shift+I` or **译** → **图片选区翻译**; box-select a scanned note or image for OCR + translation
- **Side panel**: click the extension icon, type or paste text, read the streaming result, and reopen previous translations from the date-grouped history
- **Floating button**: the **译** button opens a menu for whole-page, text-region, and image-region translation; drag it to move it, or click × to hide it
- **Keyboard shortcuts**: `Alt+Shift+T` enters region-picker mode, `Alt+Shift+I` enters image-region mode, and `Esc` cancels
- **Right-click menu**: translate the page, the selected text, or images; toggle the PDF watermark; restore the page translation
- **Streaming output (remote)**: translations grow word by word in popups and the side panel; thinking models show “Thinking · Ns” while their reasoning text stays hidden. If a third-party proxy rejects `stream`, turn it off in Options → 流式输出
- **Pre-translation (remote only)**: short text (≤100 code points) is translated as soon as the selected-text badge appears, and up to 3 short blocks on the first screen (viewport) are prefetched when region-picker mode starts — clicking later is instant

## More demos

The four core flows are shown at the top. These additional clips cover image OCR, the side panel, settings, and a quick overview. All clips are recorded from the real extension running in Chrome against a local mock API, using original sample pages and documents; no real API keys or endpoints appear. Rebuild them with [`scripts/demo/`](scripts/demo/README.md).

### Image & scanned-document OCR

<img src="docs/assets/demos/image-translate.gif" width="880" alt="Box-selecting a scanned memo in image picker mode and receiving its OCR translation.">

Enter image picker mode from the FAB menu, box-select a scanned memo or image, and get the OCR translation back.

### Side panel

<img src="docs/assets/demos/sidepanel.gif" width="880" alt="The side panel translating pasted text with streaming output and showing date-grouped history.">

Paste or type text in the side panel, stream the result, and reopen previous translations from the date-grouped history.

### Options & dual engines

<img src="docs/assets/demos/options.gif" width="880" alt="Options page with on-device and remote LLM engine cards, candy and glass themes, and streaming and pre-translation switches.">

Switch between on-device AI and any OpenAI-compatible remote model, preview the candy or glass theme, and toggle streaming output or pre-translation.

### Feature overview

<img src="docs/assets/demos/hero.gif" width="880" alt="Quick tour of region translation, selected-text translation, full-page translation, PDF overlays, and scanned-image OCR.">

A quick tour of the whole toolkit: region translation, selected-text translation, full-page translation, PDF overlays, image OCR, and more.

## Translation backends

| Mode | Internet | API Key | Notes |
|------|----------|---------|-------|
| On-device AI | download once | not needed | Chrome TranslateKit, local only |
| Remote LLM | yes | required | OpenAI-compatible APIs |

No key configured = falls back to offline mode automatically.

### Privacy in remote mode

Turning on pre-translation means the extension sends short text you have **not clicked yet** to the translation API: up to 100 code points under the selected-text badge, plus up to 3 short blocks on the first screen (viewport) when you enter region-picker mode. Prefetched results stay **in memory only** — they are written to the extension's on-disk cache only after you actually click (or otherwise translate) that text. You can turn pre-translation off in Options; the toggle shows the same note inline.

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
├── content.js              selected-text listener, popup, cache
├── page-translate.js       region-picker + full-page translation engine (FAB)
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
├── scripts/demo/           deterministic demo recorder + GIF composer
├── docs/assets/demos/      README demo GIFs
├── icons/
├── vendor/pdfjs/           PDF.js v6.5.438 (cmaps, fonts, wasm, iccs)
```

## License

MIT

## Testing

```bash
# 纯逻辑单测（零依赖，Node ≥ 20）
node --test

# 浏览器冒烟测试：真实 Chrome 装载扩展 → 内容脚本注入 → 划词 / 选区 / 全文 / PDF（内置 mock，无需 API Key）
node scripts/e2e/smoke.mjs
```

冒烟测试使用 Node 内置 `fetch`/`WebSocket` 直连 CDP，不需要任何 npm 依赖；`CHROME_PATH` 可指定浏览器路径，`--headed` 打开可见窗口排查问题。退出码 0 表示全部断言通过。
