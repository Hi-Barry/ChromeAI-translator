# 区域选择翻译 + 拖动缩放 + PDF.js 集成 设计

- **日期**: 2026-07-08
- **状态**: 已确认，待生成实现计划
- **范围**: 三个相对独立的特性，单 spec、分三阶段顺序构建

## 背景与动机

当前扩展的全文翻译存在两个痛点：

1. **选取不准**：`collectTextBlocks` 用启发式（article/main 选择器 + 排除 nav/header/footer 等）决定哪些块翻译，但页面布局千差万别——有些想翻译的没翻到，不想翻译的 UI 文案却被翻了。
2. **FAB/弹窗挡内容**：FAB 固定右下角，翻译弹窗固定在选中位置，无法移动，常挡住页面关键内容。

此外，Chrome 内置 PDF 查看器是封闭环境，内容脚本注入不了，用户无法用扩展翻译 PDF 内的文字。

## 三阶段总览

| 阶段 | 内容 | 理由 |
|------|------|------|
| **1** | 区域选择翻译（替换现有全文翻译） | 先删旧代码，避免后续两阶段与新逻辑纠缠 |
| **2** | FAB/弹窗拖动 + 8 边/角缩放 | 纯 UI 增强，独立 |
| **3** | PDF.js 集成 | 最重，依赖前两阶段稳定的翻译/弹窗逻辑 |

**构建顺序**：1 → 2 → 3。阶段 1 先清掉旧全文翻译避免两套逻辑并存；阶段 3 依赖 1/2 已稳定的弹窗与翻译通道。

---

## 阶段 1：区域选择翻译

### 行为模型

- **FAB 始终显示「译」**。单击 FAB 或按 `Ctrl+Shift+T` → 进入选取模式。
- 选取模式：鼠标悬停高亮区块 → 单击该区块 → 仅翻译该区块 → **立即退出选取**（Esc / 点空白 / 选完一块 三者任一触发即退出）。
- 每个译文块顶部右上角一个小「×」按钮，点击只移除该块译文（保留缓存）。
- 删除一键全文翻译、`hideTranslations`/`showTranslations`、译/原切换、`collectTextBlocks`、REMOTE 批处理逻辑。
- 保留：`revertAll`（设置页"清除缓存"用）、Map/IndexedDB 两级缓存、`translateWithSplitting`。
- 右键菜单 `🌐 翻译此页` → 改名 `🌐 选区翻译`，触发进入选取模式。

### 选取模式实现

进入时：
- 创建 `pointer-events: none` 的覆盖层 `<div class="ai-picker-overlay">`，绝对定位、4px 蓝色描边 + 半透明蓝色背景。
- 在 `document` 上挂 `mousemove`（节流 ~16ms）、`click`（capture 阶段拦截）、`keydown`（Esc）、`mousedown`（空白退出）。
- 暂存原 `body` 的 `user-select`，设为 `none` 防止选区干扰。

`mousemove` 处理（`onPickerMove`）：
- 用 `document.elementFromPoint(e.clientX, e.clientY)` 取目标元素。
- 向上 `closest()` 找到最近的"可翻译块"候选：`p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, pre, div`，且 `textContent.trim().length >= 2`，且 `isVisible(el)`，且不是已翻译块（无 `data-ai-translated`），且不在 `button/a/select/input/textarea` 内。
- 排除覆盖层自身与译文 wrapper（`.ai-translation`）。
- 记录为 `currentPick`，用 `getBoundingClientRect()` + `scrollX/scrollY` 定位覆盖层。

`click` 处理（`onPickerClick`，capture）：
- `e.preventDefault()` + `e.stopPropagation()` 阻止原页面响应。
- 若有 `currentPick` → 调 `translateSingleBlock(currentPick)` → 完成后 `exitPickerMode()`。
- 若无 `currentPick`（点了空白）→ 直接 `exitPickerMode()`。

退出（`exitPickerMode`）：
- 移除覆盖层 + 所有监听器。
- 恢复 `body` 的 `user-select`。

### 单块翻译 + 插入

`translateSingleBlock(blockEl)`：
1. 取 `blockEl.textContent.trim()`，短于 `MIN_TEXT_LENGTH` 跳过。
2. 查 Map 缓存 → 命中直接 `insertTranslation`。
3. 查 IndexedDB → 命中填 Map + 插入。
4. 调 `translateWithSplitting(text)` → 写 Map + 异步写 IndexedDB + 插入。
5. 失败：`showToast(err.message)`。

`insertTranslation(blockEl, translation)` 改造：
- 保留现有按标签选 wrapper 的逻辑（`LI`→`<li>`、`TD/TH`→`<div>` 子元素、其他→`<div>` 兄弟）。
- 保留复制原文样式（字体/字号/颜色/对齐等）。
- 新增：在译文 wrapper 顶部右上角加 `<span class="ai-translation-cancel" title="取消此段译文">×</span>`，绝对定位。
- × 按钮 click 监听：`e.stopPropagation()` → `wrapper.remove()` → `blockEl.removeAttribute('data-ai-translated')`。缓存保留（再次选取同块可命中）。

CSS（`.ai-translation`）新增淡背景：
```css
background: rgba(102, 126, 234, 0.08);
border-left: 3px solid rgba(102, 126, 234, 0.4);
padding: 6px 10px;
margin-top: 4px;
border-radius: 2px;
```
保持现有"复制原文样式"逻辑不冲突（字体/颜色仍 inline 复制，背景/边框由 class 提供）。

### 文件改动

- **`page-translate.js`**：
  - 删除：`collectTextBlocks`、`translateBlocks`、`parseBatchResponse`、`splitSentences` 保留（`translateWithSplitting` 用）、`hideTranslations`、`showTranslations`、`translationsHidden`、`hasExistingTranslation`、`isTranslating`、`BATCH_SIZE_REMOTE`、`CONCURRENCY_LOCAL`。
  - 新增：`enterPickerMode`、`exitPickerMode`、`onPickerMove`、`onPickerClick`、`onPickerKeyDown`、`onPickerMouseDown`、`translateSingleBlock`、`currentPick` 状态。
  - 改造：`insertTranslation` 加 × 按钮；`toggleTranslate` 重命名为 `enterTranslatePicker`；FAB 文本固定「译」；删除 `updateFABState`（不再有译/原切换状态）。
  - 保留：`showProgress`（单块翻译可显示瞬时进度，可选）、`showToast`、`revertAll`、IndexedDB 函数、`translateWithSplitting`、`translateSingle`、`splitSentences`、FAB 创建。
  - 消息监听：`trigger-page-translate` → 调 `enterTranslatePicker`（消息名保留兼容）。
- **`page-translate.css`**：新增 `.ai-picker-overlay`、`.ai-translation-cancel` 样式；`.ai-translation` 加淡背景与左边框。
- **`background.js`**：右键菜单标题「🌐 翻译此页」→「🌐 选区翻译」；菜单点击仍发 `trigger-page-translate` 消息（语义改为进入选取）；快捷键 `toggle-translation` 命令仍发同样消息。
- **`manifest.json`**：快捷键 command `description` 改为「进入选区翻译」。
- **`config.js`** / **`options.html`** / **`options.js`**：`showPageTranslateFab` 配置项保留；设置页文案「显示全文翻译悬浮按钮」→「显示翻译悬浮按钮」。

### 验收标准

- FAB 单击 → 页面进入选取模式（覆盖层就绪、鼠标悬停区块高亮）。
- 单击高亮区块 → 仅该区块翻译，译文出现在原文下方带淡背景，右上角有 ×。
- 点击 × → 该块译文移除，原文 `data-ai-translated` 属性清除。
- Esc / 点击空白 / 选完一块 → 退出选取模式，覆盖层消失。
- `Ctrl+Shift+T` → 进入选取模式。
- 右键菜单「🌐 选区翻译」→ 进入选取模式。
- 设置页「清除缓存」→ `revertAll` 移除所有译文 + 清 IndexedDB。
- 旧的一键全文翻译、译/原切换不再存在。

---

## 阶段 2：FAB/弹窗拖动 + 8 边/角缩放

### 行为模型

**FAB 拖动**：
- FAB 现有单击触发翻译。新增：在 FAB 上按住鼠标拖动（mousedown → mousemove）移动 FAB 位置。
- **区分点击 vs 拖动**：mousedown 记录坐标 + 时间戳；mouseup 时若位移 < 5px 且时长 < 300ms → 视为点击（触发选取模式）；否则视为拖动结束。
- FAB 位置存 `chrome.storage.sync`（`fabPos: {x, y}`），下次创建时定位到保存位置。边界 clamp 防止跑到视口外（含右/下边 FAB 自身尺寸）。

**弹窗拖动**：
- 弹窗任意位置按住左键拖动即移动整窗（不再需要选文，复制按钮已覆盖选文需求）。
- 位置存 `chrome.storage.sync`（`popupPos: {x, y}`），下次弹出时定位。边界 clamp。
- 拖动时不触发 resize。
- 复制/固定按钮的 mousedown 需 `stopPropagation` 防误触发拖动；这些按钮的 click 逻辑保持不变。

**弹窗 8 边/角缩放**：
- 替换现有单一左侧 resize handle，改为 8 个 handle：4 边（n/s/e/w）+ 4 角（ne/nw/se/sw）。
- 每个 handle 是绝对定位的小条/小方块，`cursor` 分别为 `n/s/e/w/nw/ne/sw/se-resize`。
- 拖动时根据 handle 的 `data-edge` 只调整对应维度：
  - `e`/`w` → 改 width（w 同时改 left）
  - `n`/`s` → 改 height（n 同时改 top）
  - 角 → 两维度联动
- 尺寸 clamp：min `200×120`，max 视口 `90%`。
- 最终宽高存 `chrome.storage.sync`（替换现有 `popupWidth` 单值，新增 `popupHeight`）。

**拖动 vs 点击冲突**：弹窗内拖动用 mousedown→mousemove 跟踪位移；若 mouseup 时位移 < 5px 视为点击（保留复制/固定按钮原有 click 逻辑）。

### 文件改动

- **`content.js`**：
  - 删除 `handleResizeMouseDown/Move/Up` 单边逻辑。
  - 新增 `handlePopupDrag(e)`：popup 本身 mousedown 触发，跟踪位移移动 popup。
  - 新增 `handlePopupResize(e)`：8 handle 通用，按 `e.target.dataset.edge` 分派维度调整。
  - `createTranslatorPopup`：渲染 8 个 resize handle（`<div class="translator-resize-handle" data-edge="n">` 等）；定位到 `popupPos`（若无则用选中位置附近，并 clamp）；popup 本身挂 mousedown 启动拖动。
  - `loadUIConfig`：加载 `fabPos`/`popupPos`/`popupWidth`/`popupHeight`；`chrome.storage.onChanged` 同步。
  - 复制/固定按钮 mousedown 加 `stopPropagation`。
- **`page-translate.js`**：`createFAB` 加拖动逻辑（mousedown 跟踪位移+时间），定位到 `fabPos`（若无则默认右下 24/24）；点击 vs 拖动判定。
- **`translator-popup.css`**：8 handle 样式（边 8px 宽/高条带、角 12×12 方块、hover 高亮、cursor 对应方向）。
- **`page-translate.css`**：FAB 拖动时的 `cursor: grabbing` 视觉反馈（可选）。
- **`config.js`**：`DEFAULT_CONFIG` 新增 `fabPos: null`、`popupPos: null`、`popupWidth: 360`（沿用）、`popupHeight: 200`（新）。`null` = 用默认位置/选中位置。

### 验收标准

- FAB 可拖动到视口任意位置，松手后位置保存；下次刷新仍在保存位置。
- FAB 单击（位移<5px）仍触发选取模式。
- 翻译弹窗可从任意位置按住拖动；位置保存；下次弹出在保存位置。
- 弹窗 8 边/角均可拖动缩放；尺寸 clamp 生效；尺寸保存。
- 复制/固定按钮点击仍正常工作，不触发拖动。
- 弹窗不超出视口（边界 clamp）。

---

## 阶段 3：PDF.js 集成

### 行为模型

**自动拦截**（不加新权限）：
- `background.js` 用 `chrome.tabs.onUpdated` 监听标签状态变化。
- 检测 URL 后缀 `.pdf`（含查询参数剥离后判断），命中 → `chrome.tabs.update(tabId, { url: chrome.runtime.getURL('pdf-viewer.html')?file=<encodeURIComponent(originalUrl)> })`。
- 排除：扩展自身页面、`file://`（无权限）、`blob:`/`data:`（特殊处理：在原页 fetch 转 Blob URL 传递——但 content script 注入不了内置查看器，故 `blob:`/`data:` PDF 不自动拦截，仅手动打开时支持）。
- 局限：无法检测无 `.pdf` 后缀但 content-type=application/pdf 的链接（用户可手动用右键打开）。这是不加权限的取舍。

**手动打开**：
- 右键菜单新增「📄 用 PDF 翻译器打开」，上下文 `page` + `link`。
- `page` 上下文：当前标签 URL 是 PDF 时打开 viewer 加载当前页（与自动拦截等价，作为自动拦截关闭时的兜底）。
- `link` 上下文：右键某个 PDF 链接 → 用 viewer 打开该链接。

**PDF.js viewer 页面**：
- 新增 `pdf-viewer.html`（扩展页面）。
- 加载 `pdfjs-dist` legacy 构建：`vendor/pdfjs/pdf.min.js` + `pdf.worker.min.js`（通过 `pdfjsLib.GlobalWorkerOptions.workerSrc` 指向 worker）。
- 加入 `web_accessible_resources`。
- 用 `pdfjsLib.getDocument(url_or_arraybuffer).promise` 加载 PDF。
- 逐页 `page.getViewport({scale})` → 渲染到 `<canvas>`；`page.renderTextLayer()` 渲染透明 `<div>` 文本层覆盖在 canvas 上（标准 PDF.js 做法），使文本可选。
- 工具条：页码输入、上一页/下一页、缩放 +/-、页宽适配。滚动加载（仅渲染可视区域附近页面，避免大 PDF 卡顿）。

**选文翻译**：
- `content.js` 在 viewer 页注入：方案 A（推荐）在 `pdf-viewer.html` 直接 `<script src="content.js">` + `<link href="translator-popup.css">`，避免 content_scripts `matches` 复杂化。
- 选文 → 现有 `handleMouseUp` 流程 → 复用现有翻译弹窗（含阶段 2 拖动/缩放）。
- 无需新翻译逻辑。
- `config.js` 在 viewer 页也可通过 `<script src>` 引入。

**明确排除**：
- 全文/选区翻译不支持 PDF（PDF 文本层 DOM 结构与普通页不同，阶段 1 的 `closest()` 选取不适用）。
- PDF 内图片中的文字（OCR）不支持。

### 文件改动

- **新增**：
  - `vendor/pdfjs/pdf.min.js`、`vendor/pdfjs/pdf.worker.min.js`（~1MB，pdfjs-dist legacy 构建）。
  - `pdf-viewer.html`：viewer UI 骨架 + 引入 pdfjs/content.js/config.js/translator-popup.css。
  - `pdf-viewer.js`：PDF 加载、页面渲染、文本层、工具条逻辑、滚动懒加载。
  - `pdf-viewer.css`：viewer 样式（工具条、页面容器、文本层定位）。
- **`manifest.json`**：
  - `web_accessible_resources` 加 `vendor/pdfjs/*`、`pdf-viewer.html`。
  - 不加新权限（用 `tabs.onUpdated`，已有 `activeTab`/`tabs` 隐式能力——`tabs.onUpdated` 不需单独权限）。
- **`background.js`**：
  - `chrome.tabs.onUpdated` 监听器：URL `.pdf` 后缀检测 + 重定向。
  - 右键菜单新增「📄 用 PDF 翻译器打开」（`contexts: ['page', 'link']`），点击构造 viewer URL 并 `chrome.tabs.create` 或 `update`。
- **`options.html` / `options.js`**：可选新增「PDF 自动拦截」开关（默认开），存 `autoInterceptPdf` 到 `chrome.storage.sync`，`background.js` 据此决定是否重定向。给用户关闭自动拦截的出口。

### 验收标准

- 访问 `https://example.com/file.pdf` → 自动跳转到扩展 viewer 页，PDF 渲染、文本可选。
- viewer 页选中文本 → 弹出翻译弹窗（复用现有逻辑，可拖动可缩放）。
- 右键 PDF 链接 → 「用 PDF 翻译器打开」→ 新标签打开 viewer 加载该 PDF。
- 右键普通页面（URL 是 PDF）→ 同上。
- 设置页可关闭自动拦截，关闭后访问 PDF 不跳转，但仍可右键手动打开。
- 非 `.pdf` 后缀的 PDF（content-type 判断）不自动拦截（已知局限，可手动打开）。

---

## 跨阶段共享与依赖

- **翻译通道**（`background.js` 的 `translate` 消息、`translateWithSplitting`、Map+IndexedDB 缓存）：三阶段共享，阶段 1 重构后阶段 3 直接受益。
- **翻译弹窗**（`content.js` 的 `createTranslatorPopup` + 拖动/缩放）：阶段 2 完善后阶段 3 复用。
- **配置持久化**（`chrome.storage.sync` + `DEFAULT_CONFIG`）：三阶段都扩展配置项。

## 风险与取舍

| 风险 | 缓解 |
|------|------|
| `elementFromPoint` 在复杂 DOM/iframe 下不准 | 不处理 iframe（PDF 也不涉及）；覆盖层 `pointer-events:none` 确保 `elementFromPoint` 穿透 |
| 拖动时弹窗跑出视口 | mousemove 实时 clamp 到视口边界 |
| PDF.js 体积 ~1MB 增加扩展大小 | 可接受；legacy 构建已是压缩版 |
| 自动拦截误判非 PDF 的 `.pdf` URL | 罕见；viewer 加载失败时显示错误提示并提供「在原页面打开」链接 |
| MV3 service worker 可能休眠导致 `tabs.onUpdated` 漏接 | MV3 保证事件监听器唤醒 worker；监听器在顶层注册 |

## 不做（YAGNI）

- PDF 全文/选区翻译（文本层 DOM 不适用 `closest()`）。
- PDF OCR。
- `blob:`/`data:` PDF 自动拦截（手动打开支持）。
- `file://` PDF（需额外权限）。
- 弹窗自动吸附边缘。
- FAB 自动避让页面元素（用户可手动拖）。
- 多标签页独立选取状态（单标签页单次选取已够）。
