# AI翻译助手

一个 Chrome 翻译扩展。支持 Chrome 内置离线 AI 和 OpenAI 兼容的远程 LLM 两种翻译方式。内置 PDF 查看器。MV3，无框架，纯 JS。

## 安装

1. 打开 `chrome://flags/#translation-api` 和 `chrome://flags/#language-detection-api`，设为 Enabled，重启 Chrome（用离线翻译才需要）
2. `chrome://extensions/` → 开发者模式 → 加载已解压的扩展 → 选本项目目录

## 用法

- **选中文本** → 自动弹出翻译结果
- `Ctrl+Shift+T` 翻译选中文本，`Esc` 关弹窗
- 右键菜单「翻译此页」全文翻译
- 右下角 FAB 按钮切换原文/译文
- 点击 PDF 链接或拖拽本地 PDF 到浏览器，自动用内置 PDF 查看器打开

设置页可配：翻译模式（离线/远程）、API Key、模型、语言、弹窗样式、PDF 自动拦截等。

## 翻译模式

| 模式 | 网络 | API Key |
|------|:---:|:-------:|
| Chrome 离线 AI | 仅首次下模型 | 不需要 |
| 远程 LLM | 需要 | 需要 |

没配 API Key 自动用离线模式。

## PDF 查看器

- 自动拦截 `.pdf` 链接和 `Content-Type: application/pdf` 的 URL
- 支持拖拽本地 PDF 文件到浏览器打开
- 本地 PDF 需要在 `chrome://extensions` 中开启「允许访问文件网址」权限
- 基于 PDF.js v6.1.200

## 文件

```
├── manifest.json          # MV3 配置
├── config.js              # 默认配置、语言码映射、工具函数
├── background.js          # Service Worker：翻译调度、API 调用、快捷键、PDF 拦截
├── content.js             # 内容脚本：选区监听、LRU 缓存、弹窗
├── page-translate.js      # 全文翻译引擎
├── page-translate.css     # 全文翻译样式
├── translator-popup.css   # 翻译弹窗样式
├── options.html/js/css    # 设置页
├── pdf-viewer.html        # PDF 查看器（PDF.js）
├── pdf-viewer-init.js     # PDF 加载桥接
├── pdf-polyfill.js        # 旧版 Chrome Math.sumPrecise polyfill
├── icons/
└── vendor/pdfjs/          # PDF.js v6.1.200
```

## 兼容模型

任何 OpenAI API 格式的模型：GPT-4o、DeepSeek、SiliconFlow、Qwen 等。

## 许可证

MIT