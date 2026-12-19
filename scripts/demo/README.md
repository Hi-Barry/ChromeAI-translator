# README 演示素材管线

`docs/assets/demos/` 里的 GIF 由这里的脚本从真实扩展录屏生成，不是手剪的：

- **录制**：`record.mjs` 启动真实 Chrome（headless），通过 CDP `Extensions.loadUnpacked` 装载仓库根目录的扩展，用 `Input.dispatchMouseEvent` / `Input.insertText` 驱动真实交互，同时按 12.5fps 抓屏；页面和文档来自 `lib/server.mjs` 里的原创夹具，翻译响应来自同一进程里的 OpenAI 兼容 mock API。
- **合成**：`compose.py` 用 Pillow 把原始帧做成统一版式的 GIF：奶油底 + 橙粉渐变（对齐设置页的软糖主题）、圆角窗口卡、片头/片尾标题卡、镜头缓推、合成光标与点击涟漪、底部字幕胶囊和步骤点，以及交叉溶解转场。

> 术语先统一：**划词翻译** = 拖选文字后点图标弹弹窗；**选区翻译** = 右下角「译」→ 文本选区翻译，鼠标悬停整块高亮、点击整块翻译；**全文翻译** = 菜单里的「翻译整页」；**PDF 翻译** = 内置 PDF 查看器里的「翻译本页」。四个入口互不混用。

产物直接入库（GIF 合计约 13MB）；`scripts/demo/.capture/`、临时 profile 都在 `.gitignore` 中。仓库仍无 npm 依赖，扩展打包（`.github/workflows/release.yml` / `ci.yml` 的 package 步骤）会排除 `docs/`、`scripts/`，所以素材不会进 CRX。

## 依赖

| 用途 | 需要 |
|---|---|
| 录制 | Node ≥ 22（内置 `fetch` / `WebSocket`）、本机 Chrome 或 Chromium |
| 合成 | Python 3.9+、Pillow（`python -m pip install pillow`） |
| 重新生成 PDF 标题图（仅改版式时） | Pillow 和中文字体 |

无需真实 API Key，也不会发出仓库外的翻译请求。

## 常用命令

```bash
# 1) 录全部场景（真实 Chrome + 本地 mock，约 2–3 分钟）
node scripts/demo/record.mjs

# 只重录某几个场景（take 名见下表）
node scripts/demo/record.mjs region selection fullpage

# 2) 合成全部 GIF 到 docs/assets/demos/
python scripts/demo/compose.py

# 只合成指定片段，并导出预览拼图到 scripts/demo/.capture/preview/
python scripts/demo/compose.py region fullpage --sheet

# 微调输出（默认 12.5fps、224 色、全局调色板、不做逐帧抖动）
python scripts/demo/compose.py --fps 15 --colors 256

# 端口被占用时
DEMO_PORT=8982 DEMO_CDP_PORT=9449 node scripts/demo/record.mjs
```

`CHROME_PATH=/path/to/chrome` 可指定浏览器（默认会找 `LOCALAPPDATA`、Program Files、`/usr/bin/google-chrome` 等常见位置）。

合成脚本默认**关闭 GIF 抖动**：大色块/文字画面下，逐帧 Floyd–Steinberg 抖动会把文件从约 1MB 推到 7MB 以上；背景用扁平色块而非大面积渐变，避免不抖动时的色带。编码采用「全局调色板 + 相邻帧差分（透明像素 + 裁剪到变化区域）」，`disposal=1` 是 Pillow 走 delta 优化的关键，改回 `disposal=2` 会退化成每帧整幅重写。

## 场景 / take 对照

| take | 录的是什么 | 输出片段 |
|---|---|---|
| `region` | 文章页：右下角「译」→ 文本选区翻译（进入 Picker）→ 悬停段落整块高亮 → 点击整块就地翻译；其余页面与内联 `<code>` 原样保留 | `region.gif`（README 顶部主视觉，四大核心 1） |
| `selection` | 文章页：拖选段落 → 点击翻译图标 → 弹窗「思考中 · Ns」→ 流式译文 → 一键复制 → **不关弹窗继续划选第二段，译文原地更新** | `selection.gif`（四大核心 2，划词翻译） |
| `fullpage` | 文章页：右下角「译」→ 翻译整页 → 标题/正文/列表/页脚逐块落位 → 滚轮下滚 → 消息代发还原（真实入口是右键） | `page-translate.gif`（四大核心 3，全文翻译） |
| `pdf-watermark` + `pdf-translate` | `/watermark.pdf` 去水印前后；干净 `/spec.pdf` 上 FAB「翻译本页」→ 段落浮层 → 点击浮层对照原文 | `pdf.gif`（四大核心 4，PDF 翻译） |
| `image` | `/scan` 页：FAB 图片选区 → 拖拽框选扫描件 → 加载 → OCR 译文弹窗 | `image-translate.gif` |
| `sidepanel` | `sidepanel.html`（430×700）：输入文本 → 翻译按钮 → 流式结果 → 翻译历史 → 点击条目回填 | `sidepanel.gif` |
| `options` | `options.html`：双引擎卡片 → 界面标签（软糖 / 玻璃主题）→ 流式输出 / 预翻译开关 | `options.gif` |

`region.gif` 是 README 顶部的主视觉（点「译」→ 文本选区翻译 → 悬停整块高亮 → 点击整块翻译）；`selection.gif` 是划词翻译（拖选 → 图标 → 流式弹窗 → 复制 → 再划一段原地更新），两者入口和交互完全不同。`page-translate.gif` 的文件名沿用历史命名，实际内容是全文翻译（整页翻译）。`hero.gif` 是功能总览混剪，不再单独录制：由 `compose.py` 里 `hero` 的 `parts` 从 `region` / `selection` / `fullpage` / `pdf-translate` / `image` 的原始帧按时间区间剪辑、加速并交叉溶解而成。改分镜只需改 `compose.py` 里的 `CLIPS` 配置（`parts` 的 `raw_start` / `raw_end` / `speed` / `xf` 和 `captions`），不必重新录屏；`tests/demo-media.test.js` 会守住「中英文 README 的前四张演示图必须是 region → selection → page-translate → pdf，第一张是 region.gif」以及「四支核心片的 take 与输出文件一一对应」。

## 夹具与 mock 要点（`lib/server.mjs`）

- 文章页 `/article`、扫描件页 `/scan`、单页双栏规格书 `/spec.pdf` 与带水印版本 `/watermark.pdf` 全部是原创演示内容（`DEMO`）。
- mock API 监听 `/v1/chat/completions`：
  - 文本请求按 `TEXT_RULES` 的关键词/正则匹配返回人工写好的中文译文；未知文本会回退为 `（未匹配演示文本）…`，并只把原文追加到 `scripts/demo/.capture/unmatched.txt`（不进控制台）。
  - 只有**当前录制场景**的指定规则才回 SSE：`selection` 场景的 `lead` 带推理心跳（展示「思考中 · Ns」），`calm` / `calm-no-code` 在弹窗不关、继续划选第二段时走流式原地更新；`sidepanel` 场景的 `sidepanel` 文本也会流式。其余选区/全文/PDF 块请求按「网关忽略 stream 返回普通 JSON」的路径快速整段返回，避免整页翻译拖到十几秒。
  - 图片请求返回固定的扫描件中文译文（延迟 1.25s，展示加载态）。
- 录制器在上一个场景结束后会清空 `translation_cache_v1` / `popupPos`，所以各场景之间不会意外命中缓存；`sidepanel` 开始前清掉 `localStorage.sidepanel_history`。

## 设计取舍 / 已知边界

- **侧边栏**：无头 CDP 截不到浏览器真实侧栏外壳，所以侧栏片段用 `sidepanel.html` 在 430×700 标签页里交互，合成时把真实文章页静帧放左侧、侧栏画面贴在右侧（对应真实 Side Panel 的视觉关系）。UI 与交互逻辑是扩展原页面。
- **划词翻译的原地更新**：第二段演示依赖真实产品的 `existingPopup` 分支（弹窗已存在时，`handleMouseUp` 直接 `reusePopupForNewTranslation`，不再出图标、也不需要再点）。录制时保持弹窗打开，拖选 `#calm` 段落（跨内联 `<code>`），服务端必须同时允许 `calm` / `calm-no-code` 回 SSE，才能看到「开启 streamOutput 后…」逐字出现而不是整段跳出来。
- **PDF 标题**：`fixtures/spec-title.jpg` 把主标题做成 PDF 里的位图（`make-fixtures.py` 生成），这样「翻译本页」只翻译 4 个正文段落，不会有一个大号中文浮层盖在英文主标题上。`makeSpecPdf` 在没有该图时会退回文本标题。
- **去水印后的正文翻译**：去水印后的水印版 PDF 文本层里还留着 `visibility:hidden` 的水印 span，段落模型会把它们并进正文（这是当前查看器的已知边界）；演示片因此对去水印使用 `/watermark.pdf` 验证、翻译段使用同版式的干净 `/spec.pdf` 录制，再通过交叉溶解衔接。两者版式、正文完全一致，仅水印开关不同。
- **去水印重载时序**：`toggle-watermark` 通过 `location.reload()` 重载查看器；加载极快时，`documentloaded` 可能早于水印流水线挂钩而漏发（真实产品的偶发时序问题，本轮未改产品代码）。`record.mjs` 在超时兜底里会补发一次 `documentloaded` 事件，让识别/遮罩跑完后再录「去水印后」这一拍；跨场景重录时如果看到水印未消失，先看 `.capture/record-report.json` 与录制日志。
- **录制分辨率**：以 1280×800 CSS 像素（DPR=1）抓屏，合成时卡内缩到 928×580。不要开 `Emulation.setDeviceMetricsOverride` 的 `deviceScaleFactor > 1` 同时抓屏+派发鼠标事件——实测 Chrome 在截图在途时会把 `Input.dispatchMouseEvent` 坐标按 DPR 重新换算，点击会落到错误位置；若改成高 DPR 需要给截图与输入加互斥。
- **隐私**：录制只使用本地原创夹具、演示 API Key（`sk-demo-key`）和本地 mock 端点；不会打印或提交用户文本。文件名/端口避免与 `scripts/e2e/smoke.mjs` 的默认值（9333 / 8899）冲突。

## 文件

```
scripts/demo/
├── record.mjs           # CDP 录制入口（take → .capture/）
├── compose.py           # Pillow 合成入口（GIF + --sheet 预览）
├── make-fixtures.py     # 生成 fixtures/spec-title.jpg（仅改 PDF 版式时用）
├── fixtures/
│   └── spec-title.jpg   # 规格书主标题位图（PDF 嵌入用）
├── lib/
│   ├── cdp.mjs          # 最小 CDP 客户端 + Chrome 启动 + PageSession
│   └── server.mjs       # 演示页面 / PDF / mock API
├── .capture/            # 录制中间产物（gitignore）
└── README.md
```
