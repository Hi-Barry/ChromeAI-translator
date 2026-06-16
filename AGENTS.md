# ChromeAI-translator Knowledge Base

**Generated:** 2026-06-16T14:30:00+08:00
**Commit:** `240cb00`
**Branch:** `main`

## Overview

Chrome Extension (MV3) for bilingual translation. Two transport modes: Chrome built-in offline AI (TranslateKit) and remote LLM (OpenAI-compatible API). No frameworks, no build step — vanilla JS.

## Structure

```
./
├── config.js              # Shared config: defaults, lang maps, error msgs, helpers
├── background.js          # Service Worker: translation dispatch, API calls, shortcuts
├── content.js             # Content script: text selection, LRU cache, popup UI
├── options.html+js+css    # Settings page
├── translator-popup.css   # Translation popup styles
├── manifest.json          # Extension manifest V3
├── icons/                 # PNG icons (16/48/128) + generator tool
└── .github/workflows/     # Release workflow (CRX packaging)
```

16 source files, ~2800 lines. Everything at root level.

## File Changes
- `page-translate.js` (+599 lines): Full-page translation engine with DOM engine, translation pipeline, FAB UI, Map + IndexedDB 两级缓存, hide/show toggle
- `page-translate.css` (+160 lines): Translation row styles, progress bar, FAB button, menu styles
- `config.js`: Added `showPageTranslateFab: false` to DEFAULT_CONFIG
- `options.html` / `options.js`: Added "显示全文翻译悬浮按钮" checkbox
- `background.js`: Added right-click context menu "🌐 翻译此页" + `contextMenus` permission
- `manifest.json`: Injected `page-translate.js` + `page-translate.css`, added `contextMenus` permission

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

## Conventions

- **Global config pattern**: No ES modules. Config exported as `window.*` globals in [config.js](config.js:195). Imported in service worker via `importScripts('config.js')`.
- **Translation modes**: `TRANSLATION_MODE.LOCAL` (offline AI) / `TRANSLATION_MODE.REMOTE` (LLM API). Modes defined as const object in [config.js:7](config.js:7).
- **MAIN world injection**: Built-in AI translation runs via `chrome.scripting.executeScript(world: 'MAIN')` because `window.Translator` only exists in page main world. The injected function ([background.js:359](background.js:359)) must be fully self-contained — no closures, no extension API references.
- **Cache key**: Translation cache keys include translation mode (`text|mode`) to prevent LOCAL/REMOTE cache pollution ([content.js:38](content.js:38)).
- **Two-tier cache**: Full-page translation uses Map (in-memory, fastest) + IndexedDB (persistent, survives refresh). Check order: Map → IndexedDB → API ([page-translate.js](page-translate.js:23)).
- **Streaming**: Thinking models (DeepSeek-R1, Qwen3, etc.) use SSE streaming ([background.js:27](background.js:27)) to avoid timeout from large `reasoning_content`.
- **Retry**: Remote API failures get max 2 retries with 1s backoff ([background.js:197](background.js:197)). Non-retriable: HTTP errors (400+), abort errors.

## Anti-Patterns

- **No ES modules**: Chrome MV3 extension limitation. `export`/`import` will break. Use `importScripts()` in service worker, `<script src>` in HTML, and `window.*` globals.
- **No Google Translate API**: Removed in v1.4.0. The only translation paths are built-in AI and LLM remote.
- **Serialization boundary**: Functions passed to `chrome.scripting.executeScript` are serialized via structured clone. Never reference variables from closure scope ([background.js:359](background.js:359) is the template).
- **No user gesture check**: `Translator.create()` requires user activation gesture in some Chrome versions. Handle `NotAllowedError` gracefully.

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
