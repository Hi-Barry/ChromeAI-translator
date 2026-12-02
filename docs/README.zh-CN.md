# AI 翻译助手

Chrome 翻译扩展。支持 Chrome 内置离线 AI 和 OpenAI 兼容远程 LLM 两种翻译方式。内置 PDF 查看器。MV3，纯 JS，无构建步骤。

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

## 功能

- 选中文本自动弹出翻译结果
- `Alt+Shift+T` 进入选区翻译模式（悬停高亮区块，单击翻译）；`Alt+Shift+I` 进入图片选区翻译；`Esc` 退出
- 右键菜单：翻译此页、翻译选中文本、图片选区翻译、切换 PDF 水印
- FAB 悬浮按钮悬停弹出三项菜单：翻译整页 / 文本选区翻译 / 图片选区翻译（PDF 查看器内不显示「翻译整页」；可拖动，× 隐藏）
- PDF 文件自动用内置查看器打开，支持翻译
- 侧边栏：输入/粘贴文本翻译，查看翻译历史

## 翻译模式

| 模式 | 联网 | API Key | 说明 |
|------|:----:|:-------:|------|
| 离线 AI | 仅首次下载模型 | 不需要 | Chrome TranslateKit |
| 远程 LLM | 需要 | 需要 | OpenAI 兼容 API |

未配置 API Key 时自动使用离线模式。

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

## 项目结构

```
├── manifest.json          MV3 配置
├── config.js              共享配置、语言码映射、工具函数（含 debugLog 开关）
├── background.js          Service Worker
├── content.js             选区监听、LRU 缓存、弹窗
├── page-translate.js      区块 / 整页翻译引擎（FAB + Picker）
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
├── icons/
└── vendor/pdfjs/          PDF.js v6.5.438
```

## 许可证

MIT
