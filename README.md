# 🌐 AI翻译助手

一个基于 Chrome Extension Manifest V3 的浏览器翻译插件，支持 **Chrome 内置离线 AI 翻译**和 OpenAI 兼容大语言模型远程翻译。

## ✨ 功能特点

- **Chrome 离线翻译**：使用 Chrome 内置 AI 翻译模型，**无需联网**，翻译完全在本地设备上进行，保护隐私
- **LLM 远程翻译**：支持 OpenAI API 兼容的大语言模型，翻译质量更高
- **全文翻译**：右键菜单"翻译此页"或点击悬浮按钮，一键翻译整个页面，保留原文排版
- **FAB 悬浮按钮**：右下角圆形按钮（译/原切换），悬停显示 × 可关闭，刷新后恢复
- **两级持久缓存**：内存 Map + IndexedDB，页面刷新后无需重新翻译
- **进度条**：页面顶部实时显示翻译进度
- **鼠标选择翻译**：选中任意网页文本，自动弹出翻译结果
- **快捷键**：`Ctrl+Shift+T` 翻译选中文本，`Esc` 关闭弹窗
- **设置页面**：双栏布局，Deep Ocean 主题，所有配置一屏可见
- **多模型支持**：兼容所有 OpenAI API 格式的模型（含推理模型思考模式开关）
- **连接测试**：设置页面一键测试 API 连接

## ⚠️ 系统要求

### Chrome 离线翻译模式
- **Chrome 版本 ≥ 131**（建议 138+）
- 需要开启以下 Chrome Flags：
  - `chrome://flags/#translation-api` → **Enabled**
  - `chrome://flags/#language-detection-api` → **Enabled**
- 首次使用会自动下载翻译模型（约 50-100MB，需联网一次）
- 仅支持桌面端 Chrome（Windows / macOS / Linux）

### 远程 LLM 翻译模式
- 有效的 API 密钥（OpenAI 或兼容服务）
- 网络连接

## 📁 文件结构

```
chrome-translator/
├── manifest.json          # 扩展配置文件（Manifest V3）
├── config.js              # 共享配置模块（默认配置、语言码映射、错误消息）
├── background.js          # Service Worker - 翻译调度、API调用、快捷键
├── content.js             # 内容脚本 - 监听文本选择、LRU缓存、显示弹窗
├── page-translate.js      # 全文翻译引擎（DOM 遍历、两级缓存、FAB 菜单）
├── page-translate.css     # 全文翻译行样式、进度条、FAB 按钮
├── translator-popup.css   # 翻译弹窗样式
├── options.html           # 设置页面
├── options.js             # 设置页面逻辑（模块化函数）
├── options.css            # 设置页面样式（Deep Ocean 主题）
├── icons/                 # 图标资源
│   ├── icon-16.png
│   ├── icon-48.png
│   └── icon-128.png
└── README.md              # 本文件
```

## 🚀 安装步骤

### 1. 准备 Chrome

如需使用离线翻译模式：
1. 打开 `chrome://flags/#translation-api`，设为 **Enabled**
2. 打开 `chrome://flags/#language-detection-api`，设为 **Enabled**
3. 重启 Chrome

### 2. 加载扩展到 Chrome

1. 打开 Chrome 浏览器，访问 `chrome://extensions/`
2. 开启右上角的"开发者模式"
3. 点击"加载已解压的扩展程序"
4. 选择本项目文件夹
5. 扩展将自动安装并显示在工具栏

### 3. 配置设置

1. 点击扩展图标，选择"选项"（或右键扩展图标 → 选项）
2. 选择翻译模式：
   - **Chrome 离线翻译** — 无需配置，直接使用
   - **远程 LLM 翻译** — 需填写 API 配置
3. 远程模式需配置：
   - **API 密钥**：你的 API Key
   - **API Base URL**：API 服务端点
   - **模型**：选择使用的 AI 模型
4. 设置目标语言和翻译偏好

## ⚙️ 配置说明

### 翻译模式

| 模式 | 说明 | 是否需要网络 | 是否需要 API Key |
|------|------|:---:|:---:|
| 📦 Chrome 离线翻译 | 使用 Chrome 内置 AI，翻译在本地设备完成 | 仅首次下载模型 | ❌ |
| 🤖 远程翻译 | 调用远程大语言模型 API | ✅ | ✅ |

> 未配置 API 密钥时，系统自动降级为 Chrome 离线翻译。

### API 配置（远程翻译模式）

| 配置项 | 说明 | 默认值 |
|--------|------|--------|
| API 密钥 | OpenAI 或兼容服务的 API Key | - |
| API Base URL | API 服务端点 | `https://api.openai.com/v1` |

支持的 API 服务：
- OpenAI 官方 API
- SiliconFlow
- DeepSeek
- 其他兼容 OpenAI API 格式的服务

### 模型选择

| 模型 | 说明 |
|------|------|
| gpt-4o | 最新多模态模型，速度快质量高 |
| gpt-4o-mini | GPT-4o 轻量版，性价比高 |
| deepseek-chat | DeepSeek 通用对话模型 |
| deepseek-reasoner | DeepSeek 推理模型（支持思考模式开关） |
| 自定义 | 输入其他模型名称 |

### 界面设置

| 配置项 | 说明 | 默认值 |
|--------|------|--------|
| 字体大小 | 翻译弹窗字体大小（px） | 14 |
| 弹窗宽度 | 翻译弹窗宽度（px） | 280 |
| 边框宽度 | 翻译弹窗边框宽度（px） | 2 |
| 边框颜色 | 翻译弹窗边框颜色 | `#1a365d` |
| 显示全文翻译悬浮按钮 | 是否在页面右下角显示 FAB | 关闭 |
| 清除全文翻译缓存 | 一键清除所有标签页的翻译缓存（含 IndexedDB） | — |

### 快捷键

| 快捷键 | 功能 |
|--------|------|
| `Ctrl+Shift+T` | 触发选中文本翻译 |
| `Esc` | 关闭翻译弹窗 |

快捷键可在 `chrome://extensions/shortcuts` 中修改。

## 🛠️ 技术架构

### 两套翻译路径

**离线翻译（Chrome 内置 AI）：**
```
Content Script  ──►  Service Worker  ──►  chrome.scripting.executeScript
                                           (world: 'MAIN')
                                                  │
                                                  ▼
                                           window.Translator API
                                           (页面主世界，本地 AI 模型)
```

**远程翻译（LLM API）：**
```
Content Script  ──►  Service Worker  ──►  OpenAI 兼容 API (HTTPS)
```

### 全文翻译管线

```
右键菜单 / FAB 点击
       │
       ▼
page-translate.js (content script, IIFE)
       │
       ├── collectTextBlocks()   ← 3 级容器检测 + 8 项过滤
       │
       ├── translateBlocks()
       │     ├── LOCAL 模式: 并发 5 段, 逐段翻译
       │     │     └── 长句自动 splitSentences() 逐句发送
       │     └── REMOTE 模式: 每批 10 段编号合并发送
       │           └── parseBatchResponse() 解析 [N] 格式
       │
       ├── insertTranslation()   ← 按元素类型合法插入 (li/td/p)
       │     └── 复制原文 8 项 CSS 样式
       │
       ├── 两级缓存 (Map + IndexedDB, 读取顺序: Map → DB → API)
       │
       ├── showProgress() / hideTranslations() / showTranslations()
       │
       └── FAB 按钮 (译↔原切换, 悬停 × 关闭)
```

### 核心技术

- **Manifest V3**：Chrome 扩展最新版本
- **Content Script**：注入网页监听文本选择事件
- **Service Worker**：后台翻译调度和 API 调用
- **chrome.scripting.executeScript (MAIN world)**：在页面主世界中调用 `window.Translator` API
- **Chrome Storage**：本地存储用户配置
- **IndexedDB**：全文翻译持久化缓存，页面刷新不丢失

## 🔒 安全说明

### 离线翻译模式
- ✅ 全部在本地设备完成，**内容不会离开浏览器**
- ✅ 无需 API 密钥
- ✅ 无需联网（除首次下载模型外）

### 远程翻译模式
- ⚠️ API 密钥存储在浏览器的 `chrome.storage` 中
- ⚠️ 翻译文本通过 HTTPS 发送至 API 服务端
- 适合**个人使用**，不建议公开分发

## 📝 使用示例

### 离线翻译（首次需要下载语言包）

1. 打开 `chrome://flags/#translation-api`，设为 **Enabled**，重启 Chrome
2. 打开扩展设置页，在「离线翻译语言包」区域查看状态
3. 如显示"语言包未安装"，点击 **📥 安装语言包** 按钮
4. 在打开的 `chrome://on-device-translation-internals/` 页面搜索 `zh` 和 `en`，安装对应语言包
5. 安装完成后回到设置页，应显示"语言包已安装，可离线使用"
6. 选择翻译模式为"Chrome 离线翻译"
7. 选中网页文本，翻译结果 1-2 秒返回（后续完全离线使用）

### 远程 LLM 翻译
1. 配置 API 密钥和模型
2. 选择翻译模式为"远程翻译"
3. 选中文本，由大语言模型进行高质量翻译

### 全文翻译

**方式一：右键菜单**
1. 在任意页面空白处右键
2. 选择菜单项"翻译此页"
3. 页面顶部显示紫色进度条，翻译完成后每段原文下方出现译文
4. 再次右键选择"翻译此页"可切换显示/隐藏译文

**方式二：FAB 悬浮按钮**
1. 在设置页开启"显示全文翻译悬浮按钮"
2. 页面右下角出现圆形「译」按钮
3. 点击按钮开始翻译，译文显示后按钮变为「原」（点击切换原文/译文）
4. 悬停按钮显示红色 ×，点击后当前会话隐藏按钮，刷新后恢复

**缓存说明**
- 翻译结果同时缓存在内存（Map）和 IndexedDB 中
- 同一页面刷新后直接读取缓存，无需重新调用翻译 API
- 在设置页点击"清除全文翻译缓存"可清空所有标签页的持久缓存

### 自定义翻译风格（远程模式）

在设置页面修改 System Prompt：

```
你是一位专业的技术文档翻译专家。请将以下文本翻译成简体中文，
保持专业术语的准确性，并使用流畅自然的表达方式。
```

## 🐛 故障排除

### Chrome 离线翻译失败

1. **"API 不可用"** — 确认 `chrome://flags/#translation-api` 已开启并重启 Chrome
2. **"模型未下载"** — 首次使用需联网下载模型，请确保网络连接正常
3. **"需要用户激活"** — 通过快捷键（Ctrl+Shift+T）触发首次翻译
4. **无痕模式** — 离线翻译在无痕模式下不可用
5. **Chrome 版本过低** — 需要 Chrome 131+，建议升级到最新版

### 远程翻译失败

1. 检查 API 密钥是否正确设置
2. 确认网络连接正常
3. 在设置页点击"测试连接"验证 API 配置
4. 查看控制台错误信息（F12 → Console）

### 扩展无法加载

1. 确认所有必要文件存在
2. 检查图标文件是否已添加
3. 验证 manifest.json 格式正确

### 快捷键不生效

1. 访问 `chrome://extensions/shortcuts`
2. 检查是否有快捷键冲突
3. 重新设置快捷键

### 全文翻译问题

1. **翻译内容不全** — 全文翻译优先在 `<article>`/`<main>` 内查找，如果页面使用非标准布局，可在 GitHub 提交 Issue 附带页面地址
2. **右键菜单没有"翻译此页"** — 确认扩展已正确加载，刷新页面后重试
3. **FAB 按钮不显示** — 检查设置页"显示全文翻译悬浮按钮"已开启
4. **FAB 按钮被页面元素遮挡** — 悬停 FAB 显示 × 可关闭当前会话的 FAB，或调整页面布局
5. **翻译结果显示位置错乱** — 表格和列表的翻译行使用特殊插入策略（`<li>` 内插入同级 `<li>`，`<td>` 内追加 `<div>`），如有异常请提交 Issue

## 📋 更新日志

### v1.6.0 (2026-06-18)

- **设置页面全面焕新**：Deep Ocean 主题配色（海军蓝 #1E3A5F + 珊瑚橙 #E8724A），去除紫渐变
- **双栏布局**：720px 宽卡片 + 两列网格，所有设置项一屏可见
- **模式状态徽章**：Header 显示实时翻译模式（离线/远程/已降级）
- **Toast 提示系统**：滑入式提示替代旧版内联状态条，点击关闭
- **CSS 自定义属性**：统一主题变量体系，便于后续定制
- **字体调大**：全线字号 +1px，提升可读性
- **全文翻译优化**：智能内容容器检测（article/main），支持表格/列表元素合法插入
- **选择图标防闪烁**：双击/三连击的第二击不移除选择图标
- **FAB 可关闭**：悬停全文翻译按钮显示 ×，点击后当前会话隐藏，刷新后恢复

### v1.5.0 (2026-05-08)

- ⏱️ **超时防护**：`Translator.create()` 增加 10 秒超时，`translate()` 增加 15 秒超时，彻底解决「正在翻译...」永久挂起
- 🔍 **语言包检测**：设置页新增「离线翻译语言包」区域，实时检测 `Translator.availability()` 状态
- 📥 **一键安装**：提供「安装语言包」按钮，直接跳转 `chrome://on-device-translation-internals/`
- 💬 **友好提示**：翻译超时自动显示错误提示，引导用户安装语言包
- 📖 **更新文档**：添加首次离线翻译配置步骤

### v1.4.0 (2026-05-08)

- 📦 **Chrome 离线翻译**：集成 Chrome 内置 AI 翻译 API（`window.Translator`），替代原有的 Google 在线翻译接口
- 🔒 **真正离线**：翻译完全在本地设备完成，内容不会离开浏览器
- 🎯 **架构升级**：通过 `chrome.scripting.executeScript(world: 'MAIN')` 在页面主世界中调用内置 AI API
- 🔍 **AI 可用性检测**：设置页面实时显示 Chrome 内置 AI 翻译是否可用
- 📝 **语言码适配**：支持 BCP 47 标准语言码（zh-Hant 等）
- 🗑️ **移除 Google 在线 API**：完全删除 `translate.googleapis.com` 调用

### v1.3.0 (2026-04-18)

- 🌐 **新增翻译模式**：Google 免费翻译 API（本地）和远程 LLM 翻译
- 🔄 **自动降级**：未配置 API Key 时自动使用 Google 翻译
- 🎨 **翻译模式切换 UI**：设置页面新增 Radio 卡片组

### v1.1.0 (2026-04-09)

- 🔧 **共享配置模块**：新增 `config.js`
- 🧠 **智能思考模式**：`disableThinking` 参数仅对支持思考的模型生效
- 🗂️ **LRU 缓存**：翻译缓存实现 LRU 策略，最大 100 条
- 🔍 **连接测试**：设置页面新增测试连接按钮
- 🌐 **新增模型**：支持 DeepSeek Chat / Reasoner

### v1.0.0 (2026-04-03)

- 🎉 初始版本发布

## 📄 许可证

MIT License

## 🤝 贡献

欢迎提交 Issue 和 Pull Request！

## 📧 联系方式

如有问题或建议，请通过以下方式联系：
- 提交 GitHub Issue
