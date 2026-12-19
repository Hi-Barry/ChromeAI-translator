# AI 翻译助手

Chrome 翻译扩展。支持 Chrome 内置离线 AI 和 OpenAI 兼容远程 LLM 两种翻译方式。内置 PDF 查看器。MV3，纯 JS，无构建步骤。

<p align="center"><strong>四大核心功能：选区翻译 · 划词翻译 · 全文翻译 · PDF 翻译</strong></p>

## 四大核心功能

### 1. 选区翻译（主视觉）

<p align="center">
  <img src="assets/demos/region.gif" width="900" alt="选区翻译：点页面右下角「译」→ 文本选区翻译，悬停让整块高亮，点一下就把整块译文插在原文下方；内联代码和页面其余部分保持原样。">
</p>

点页面右下角的 **译** 按钮 → **文本选区翻译**，鼠标移到要翻的区块上，整块高亮后点一下，整块译文就插到原文下方；内联代码和页面其余部分保持原样。注意：这是**选区翻译**，不是拖选文字的划词弹窗。

### 2. 划词翻译

<img src="assets/demos/selection.gif" width="880" alt="划词翻译：拖选一段文字，点翻译图标，在弹窗里看流式译文；一键复制后弹窗不关，再划选下一段，译文原地更新。">

在任意网页拖选文字 → 出现翻译图标 → 点击弹出带原文对照的译文，流式输出。弹窗不关，继续划选下一段，译文原地更新；顶部可复制、固定或重译。

### 3. 全文翻译

<img src="assets/demos/page-translate.gif" width="880" alt="全文翻译：从悬浮「译」菜单选「翻译整页」，标题、正文和列表逐块就地翻译，滚动查看后可右键还原原文。">

点 **译** → **翻译整页**，整页的标题、正文、列表和页脚都会逐块翻译，译文贴在原文下方。滚动看完后，右键 → **还原整页翻译** 即可恢复原文。

### 4. PDF 翻译

<img src="assets/demos/pdf.gif" width="880" alt="PDF 翻译：PDF 用内置查看器打开，右键去水印，点「翻译本页」生成段落级译文浮层，点浮层可对照原文。">

PDF 直接在内置查看器里打开，需要时先去水印，再点 **译** → **翻译本页**。译文以段落级浮层贴在原文旁；点浮层可临时对照原文。

## 安装

### Chrome 应用商店

https://chromewebstore.google.com/detail/occjdmfnginfhpnojdjkjaiakfakonkk

### 源码安装（开发用）

```
chrome://extensions → 开发者模式 → 加载已解压的扩展 → 选本项目目录
```

本地翻译需要开两个 flag：
- `chrome://flags/#translation-api` → Enabled
- `chrome://flags/#language-detection-api` → Enabled

## 更多能力

- **图片 / 扫描件翻译**：`Alt+Shift+I`，或 **译** → **图片选区翻译**，框选后 OCR + 翻译
- **侧边栏**：点扩展图标，输入或粘贴文字，看流式译文并查看按天分组的翻译历史
- **悬浮按钮**：右下角「译」打开菜单：翻译整页 / 文本选区翻译 / 图片选区翻译；可拖动，× 隐藏
- **快捷键**：`Alt+Shift+T` 进入选区翻译，`Alt+Shift+I` 图片选区翻译，`Esc` 取消
- **右键菜单**：翻译此页、翻译选中文本、图片选区翻译、切换 PDF 水印、还原整页翻译
- **流式输出（远程）**：译文在弹窗与侧边栏逐段出现；思考模型显示「思考中 · Ns」，推理原文不渲染。代理不支持 `stream` 时，可在设置页关掉「流式输出」
- **预翻译（仅远程）**：划词翻译图标出现时提前翻译 ≤100 码点的短文本；进入选区翻译模式时预取首屏（视口）内最多 3 个短块，点下去即出结果

## 更多演示

四个核心功能已展示在页面上方。以下是图片 OCR、侧边栏、设置与功能总览的补充短片。同样由真实扩展在 Chrome 中连接本地 mock API 录制，示例页面和文档均为原创内容，画面中不出现真实 API Key 或端点。素材可用 [`scripts/demo/`](../scripts/demo/README.md) 重新生成。

### 图片与扫描件 OCR

<img src="assets/demos/image-translate.gif" width="880" alt="在图片选区模式中框选扫描件，松开后返回 OCR 翻译结果。">

从 FAB 菜单进入图片选区翻译，拖拽框选扫描件或图片区域，松开即可得到识别后的译文。

### 侧边栏

<img src="assets/demos/sidepanel.gif" width="880" alt="侧边栏输入文本后流式返回译文，并按日期分组保存翻译历史。">

在侧边栏输入或粘贴文本，译文随流式输出逐段出现；翻译历史按天分组，点击条目即可回填结果。

### 设置与双引擎

<img src="assets/demos/options.gif" width="880" alt="设置页中的本地离线和远程 LLM 引擎卡片、软糖与玻璃主题、流式输出与预翻译开关。">

在本地离线 AI 与任意 OpenAI 兼容远程模型之间切换，预览软糖 / 玻璃主题，并按需开关流式输出和预翻译。

### 功能总览

<img src="assets/demos/hero.gif" width="880" alt="功能总览：选区翻译、划词翻译、全文翻译、PDF 浮层译文、图片 OCR 等。">

全部功能的一眼速览：选区翻译、划词翻译、全文翻译、PDF 浮层译文、图片 OCR 等。

## 翻译模式

| 模式 | 联网 | API Key | 说明 |
|------|:----:|:-------:|------|
| 离线 AI | 仅首次下载模型 | 不需要 | Chrome TranslateKit |
| 远程 LLM | 需要 | 需要 | OpenAI 兼容 API |

未配置 API Key 时自动使用离线模式。

### 远程模式的隐私说明

开启预翻译后，扩展会把**你还没点击过**的短文本发给翻译 API：划词翻译图标出现时最多 100 码点，进入选区翻译模式时最多 3 个首屏（视口）内的短块。预取结果**只存在内存里**，只有你真的点击（或实际翻译）了那段文本，它才会写入扩展的本地缓存；未点击的文本不会长期留存。可在设置页关闭「预翻译」，开关下方有同样的内联说明。

本地离线模式不做预翻译：本地每次调用都会重建翻译器实例，冷启动时预取反而更慢。

## PDF 查看器

基于 PDF.js v6.5.438（全量打包，cmaps、字体、wasm、ICC 都在本地）。

- 自动拦截 `.pdf` 链接和 `Content-Type: application/pdf`
- 支持拖拽本地 PDF 文件（需在 chrome://extensions 开启「允许访问文件网址」）
- 右键菜单切换水印显隐
- PDF 内翻译与网页翻译共用同一后端

## 配置

设置页覆盖：
- 翻译模式切换
- API 密钥、地址、模型选择
- 目标语言、System Prompt
- 弹窗字体大小、宽高、边框颜色/粗细
- PDF 自动拦截开关
- 图片翻译（独立 API 配置，用于扫描件 OCR / 多模态模型）
- 流式输出开关（默认开启；代理不支持 `stream` 时的逃生门）
- 预翻译开关（仅远程生效，默认开启；开关下方内联隐私说明）

## 项目结构

```
├── manifest.json          MV3 配置
├── config.js              共享配置、语言码映射、工具函数（含 debugLog 开关）
├── background.js          Service Worker
├── content.js             划词翻译监听、LRU 缓存、弹窗
├── page-translate.js      选区 / 全文翻译引擎（FAB + Picker）
├── page-translate.css
├── translator-popup.css
├── toast.js               共享轻提示（唯一实现）
├── options.html/js/css    设置页
├── pdf-viewer.html        PDF 查看器入口
├── pdf-viewer-init.js     PDF 与扩展的桥接
├── pdf-polyfill.js        Chrome Math.sumPrecise polyfill
├── sidepanel.html/js/css  侧边栏
├── image-translate.js     图片 OCR 翻译
├── tests/                 node --test 测试（含源码级守卫）
├── scripts/demo/          演示 GIF 录制（真实 Chrome + 本地 mock）与 Pillow 合成脚本
├── docs/assets/demos/     README 演示 GIF
├── icons/
└── vendor/pdfjs/          PDF.js v6.5.438
```

## 许可证

MIT
