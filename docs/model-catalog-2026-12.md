# 各厂商模型清单调研（2026-12-02）

> 目的：为设置页「文本模型 / 图片模型」下拉框与 `THINKING_MODEL_PATTERNS` 提供更新依据。
> 数据来源：各厂商官方文档 + OpenRouter `/api/v1/models` + OpenCode Zen `/zen/v1/models`（均为本次实时抓取，2026-12-02）。
> 标注：**[官方]** = 厂商文档/接口确认；**[聚合]** = 仅从 OpenRouter/OpenCode 元数据看到，官方平台未见同名 ID。

---

## 0. 仓库现状（待更新的三份清单）

| 位置 | 内容 | 问题 |
|------|------|------|
| `options.html` `#model` 下拉 | OpenAI `gpt-4o-mini` / `gpt-4o`、DeepSeek `deepseek-chat` / `deepseek-reasoner` | OpenAI 4o 世代、DeepSeek 两个模型**都已不在官方价格表** |
| `config.js` `IMAGE_MODEL_OPTIONS` | `kimi-k2.6`、`MiniMax-M3`、`qwen-vl-max`、`qwen3-vl-plus`、SiliconFlow 三条 | `kimi-k2.6` 已停止向新用户开放、2026-12 底全面下线；`qwen-vl-max` 在新版列表已不在推荐位 |
| `config.js` `THINKING_MODEL_PATTERNS` | 8 条正则 | `deepseek-flash` / `deepseek-v4-pro` / `qwen4-max` **匹配不到**，而这三家思考默认开启 → 会走 30s 非流式超时 |
| `config.js` `detectProvider` | 只识别 siliconflow / anthropic / deepseek | 思考开关参数其实是**按厂商**分歧的，见 §2 |
| `remote-assembly.js` 关闭思考 | 统一发 `enable_thinking: false` | 只有 DashScope / SiliconFlow 认；DeepSeek/GLM/火山用的是 `thinking.type` |

---

## 二、厂商逐家清单

### 1. DeepSeek —— [官方] `https://api.deepseek.com`

| 模型 ID | 上下文 | 视觉 | 思考 |
|---------|--------|------|------|
| `deepseek-flash`（= V4.1-Flash-1017） | 1M | ✅ | 默认开 |
| `deepseek-v4-pro`（= V4-Pro-0813） | 1M | ❌ | 默认开 |

- 旧名 `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` 仍被接受，但已**退役**，请求实际由 V4.1-Flash-1017 承接并按 Flash 计费。
- `deepseek-chat` / `deepseek-reasoner`：官方价格表已无此二项（我们设置页默认值就是它们）。
- **关闭思考**：`{"thinking": {"type": "disabled"}}`；强度 `reasoning_effort: low|high|max`（默认 high）。思考模式下 `temperature/presence_penalty/frequency_penalty` 不生效、`top_p` 被约束到 0.95–1.0。

### 2. 智谱 GLM —— [官方] `https://open.bigmodel.cn/api/paas/v4`

语言/多模态（现行）：`GLM-5.4`（API 待开放）、`GLM-5.3`、`GLM-5.3-Flash`、`GLM-5.3-FlashX`、`GLM-5.3-FlashX-Legal`、`GLM-5.2`、`GLM-5.1`、`GLM-5V-Turbo`、`GLM-5-Turbo`、`GLM-5`、`GLM-4.7`、`GLM-4.7-FlashX`、`GLM-4.7-Flash`（免费）、`GLM-4.6V`、`GLM-4.6V-Flash`（免费）、`GLM-4.6`、`GLM-4.5` / `GLM-4.5-Air` / `GLM-4.5-AirX` / `GLM-4.5-Flash`（免费）、`GLM-4.1V-Thinking-Flash(X)`（免费）、`GLM-4-Long`(1M)、`GLM-4-Flash(X)-250414`（免费）
其它模态：`GLM-OCR`（文档解析）、`GLM-Image`、`GLM-ASR-2512`、`GLM-TTS`、`CogVideoX-3`

- **关闭思考**：GLM-4.7 及以前 `thinking.type: enabled/disabled`；**GLM-5.3 起只能 `enabled`，不能禁用**，官方要求迁移成 `reasoning_effort: low|high|max`（默认 max）。
- 提示：`GLM-OCR` 值得作为图片/扫描件翻译候选（专做文档版式）。

### 3. 月之暗面 Kimi —— [官方] `https://api.moonshot.cn/v1`

| 模型 ID | 说明 |
|---------|------|
| `kimi-k3.1-pro` | 旗舰，3T 级，原生视觉，1M，`reasoning_effort` low/high/max（默认 max） |
| `kimi-k3.1-pro-highspeed` | 同上 2–3× 速度版 |
| `kimi-k3` | 上一代开源旗舰（2.8T），视觉，1M |

- 已下线/停新：`kimi-k2.7-code(-highspeed)`、`kimi-k2.6`（**停新用户，2026-12 底全面下线**）、`kimi-k2.5`、`moonshot-v1-*` 全系、`kimi-k2-thinking*`、`kimi-latest`、`kimi-thinking-preview`。
- **思考**：K3 系列**始终推理**，`thinking` 字段**不支持**，只能调 `reasoning_effort`。

### 4. MiniMax —— [官方] OpenAI 兼容 `https://api.minimax.cn/v1`（另有 Anthropic 兼容 `/anthropic`）

| 模型 ID | 上下文 | 多模态 | 思考 |
|---------|--------|--------|------|
| `MiniMax-M3.1-Flash` | 1M | ✅ 原生 | 默认开，`effort` 可调 |
| `MiniMax-M3` | 1M | ✅ 原生 | 默认开 |

- M2.5 / M2.7 系列：2026-10-19 停新，**2026-11-18 正式下线**（存量请求路由到 M3.1 Flash）。
- 思考默认开启、无需配置；无“完全关闭”开关。

### 5. 阶跃星辰 StepFun —— [官方] `https://api.stepfun.com/v1`

| 模型 ID | 上下文 | 多模态 | 备注 |
|---------|--------|--------|------|
| `step-5` | 1M | ✅ 文本/图片/视频 | 旗舰，Agentic Work |
| `step-5-preview` | 1M | ✅ | 新一代旗舰基模 |
| `step-3.7-flash` | 256K | ✅ | 三档推理强度 low/medium/high |
| `step-3.5-flash` | 256K | ❌ 纯文本 | 高速推理 |
| `Step-1o Turbo Vision` / `Step-1o Audio` | — | 视觉 / 语音 | 历史系列 |

### 6. 阿里百炼 DashScope —— [官方] `https://dashscope.aliyuncs.com/compatible-mode/v1`

- **文本 / 视觉混合**（同一模型可吃文本+图+视频）：`qwen4-max`、`qwen3.8-max` / `qwen3.8-max-0902` / `qwen3.8-max-prime`、`qwen3.8-flash`、`qwen3.8-27b`、`qwen3.7-max` / `qwen3.7-plus` / `qwen3.7-flash`、`qwen3.6-plus/flash`、`qwen3.5-plus/flash`、`qwen-plus/max/flash/long`、`qwen3-vl-plus`、`qwen3.8-omni-flash`
- **翻译专用**：`qwen-mt-plus` / `qwen-mt-flash` / `qwen-mt-lite`（**翻译场景专用，值得进下拉**）
- **OCR**：`Qwen-OCR`；图像生成：`qwen-image-3.0-pro`、`wan2.7-image-pro`、`wan3.0-video`
- **第三方托管**（同端点换 model 名即可）：`deepseek-v4-pro-0813`、`deepseek-v4.1-flash`、`kimi/kimi-k3`、`kimi-k3`、`glm-5.3`、`ZHIPU/GLM-5.3`、`MiniMax-M3.1-Flash`、`mimo-v2.6-pro-ultraspeed`
- **思考**：`enable_thinking`（混合思考）；`qwen4-max`、`qwen3.8-max(-0902)` **默认开启思考**，需显式关闭；部分模型为“仅思考模式”不可关。

### 7. 字节 火山方舟 —— [官方] `https://ark.cn-beijing.volces.com/api/v3`

- 文本/多模态（均带「深度思考」标签，默认开启）：`doubao-seed-evolving`（1024K 快速迭代）、`doubao-seed-2-1-pro-260915`、`doubao-seed-2-1-lite-260915`、`doubao-seed-2-1-turbo-260628`、`doubao-seed-2-0-pro-260215` / `-lite` / `-mini`
- **翻译专用**：`doubao-seed-translation-250915`
- 不支持深度思考：`doubao-seed-character-*`
- 图像/视频：`doubao-seedream-5-5` / `5-0-pro` / `5-0-flash`、`doubao-seedance-2-5` / `2-0`
- **关闭思考**：Chat API `thinking.type=disabled`

### 8. 腾讯混元 —— [官方] 原平台 `https://api.hunyuan.cloud.tencent.com/v1`，**正迁移至 TokenHub**

- 现行：`hunyuan-a13b`（混合推理，`query` 前加 `/no_think` 切快思考）、`hunyuan-translation`、`hunyuan-translation-lite`（**翻译专用**）、`hunyuan-role-latest`、`hunyuan-vision-1.5-instruct`、`hunyuan-t1-vision-20250916`、`hunyuan-turbos-vision-video`
- [聚合] OpenRouter 侧新命名：`hy3`(256K)、`hy4`(1M，视觉)、`hy4-flash`(1M，视觉)、`hy4-preview`、`hy-mt2-1.8b/7b/30b-a3b`（**翻译专用小模型**）
- ⚠️ 官方公告：功能逐步迁至 TokenHub，原平台不再新增模型能力、停售新购。→ 建议下拉暂不主推腾讯，或标注“迁移中”。

### 9. OpenRouter —— [官方] `https://openrouter.ai/api/v1`

468 个模型（本次全量抓取）。与翻译相关的重点聚合行：
`deepseek/deepseek-v4-pro`、`deepseek/deepseek-v4.1-flash`、`z-ai/glm-5.3`、`z-ai/glm-5.3-flash`（视觉+视频）、`minimax/minimax-m3`、`minimax/minimax-m3.1-flash`、`stepfun/step-5`、`stepfun/step-3.7-flash`、`qwen/qwen4-max`、`qwen/qwen3.8-max-0902`、`qwen/qwen3.7-plus`、`moonshotai/kimi-k3.1-pro`、`tencent/hy4`、`x-ai/grok-4.7`
- 思考参数：`reasoning: { effort }`；上下文上限普遍 1M–2M。

### 10. OpenCode Zen / Console —— [官方] `https://opencode.ai/inference/openai/v1`

96 个可用模型，**元数据最全**（`capabilities.reasoning.supported` + `effort` 档位、`modalities.input` 视觉位、`compatibility.reasoning_field`）。
代表行：`claude-opus-5.5` / `claude-sonnet-5.5`、`gpt-6.1-sol` / `gpt-6.2-sol`、`gemini-4-argon`、`grok-4.7`、`kimi-k3.1-pro`、`glm-5.3`、`minimax-m3`、`qwen3.8-max`、`deepseek-v4-pro`、`deepseek-v4.1-flash`、`gpt-image-2.5-sunburst`
- 免费档（`*-free`）需 OpenCode 客户端，付费模型可用普通 API Key。

---

## 三、差异对照：我们清单里该动谁

| 现有条目 | 判定 | 建议 |
|----------|------|------|
| `gpt-4o-mini` / `gpt-4o`（默认值） | ⚠️ 过时世代 | 换 `gpt-6.1-sol` / `gpt-6.2-sol` / `gpt-5.5`（按你实际可用 API 定） |
| `deepseek-chat` / `deepseek-reasoner` | ❌ 官方已无 | 换 `deepseek-flash`（默认，便宜+视觉）/ `deepseek-v4-pro` |
| `kimi-k2.6`（**图片默认模型**） | ❌ 停新、年底下线 | 换 `kimi-k3.1-pro` |
| `MiniMax-M3` | ✅ 仍在 | 保留，并加 `MiniMax-M3.1-Flash` |
| `qwen-vl-max` | ⚠️ 已非推荐位 | 换 `qwen3-vl-plus` / `qwen4-max` |
| `qwen3-vl-plus` | ✅ 仍在 | 保留 |
| SiliconFlow 3 条 | ⚠️ 本次未验证其目录 | 建议单独核实（其 `/v1/models` 需 Key） |
| 缺整个 StepFun / 火山 / 阿里 qwen-mt / 混元 | 🆕 | 见下方候选清单 |

---

## 四、建议的下拉候选（供你勾选）

**文本翻译（optgroup 分组）**
- DeepSeek：`deepseek-flash`（推荐默认）、`deepseek-v4-pro`
- 智谱 GLM：`glm-5.3-flash`（快/便宜）、`glm-5.3`、`glm-4.7-flash`（免费）
- Kimi：`kimi-k3.1-pro`、`kimi-k3.1-pro-highspeed`
- MiniMax：`MiniMax-M3.1-Flash`、`MiniMax-M3`
- 阶跃：`step-3.7-flash`、`step-5`
- 阿里：`qwen4-max`、`qwen3.8-flash`、`qwen-mt-plus`（**翻译专用**）、`qwen-mt-flash`
- 字节：`doubao-seed-2-1-lite-260915`、`doubao-seed-translation-250915`（**翻译专用**）
- 腾讯：`hunyuan-translation`（标注“平台迁移中”）
- 聚合：OpenRouter / OpenCode Zen 各留 1–2 条代表模型
- 其它：`custom`

**图片/多模态翻译（`IMAGE_MODEL_OPTIONS`）建议 12 条以内**
`kimi-k3.1-pro`、`MiniMax-M3.1-Flash`、`qwen3-vl-plus`、`qwen4-max`、`glm-5.3-flash`、`step-3.7-flash`、`doubao-seed-2-1-lite-260915`、`deepseek-flash`（唯一带视觉的 DeepSeek）、`GLM-OCR`（扫描件专用）、`custom`

---

## 五、顺带必须改的代码（否则换清单会踩坑）

1. **`THINKING_MODEL_PATTERNS` 全面重写**：现正则漏掉 `deepseek-flash`、`deepseek-v4-pro`、`qwen4-max`、`step-5`、`MiniMax-M3*`、`doubao-seed-*`、`kimi-k3*`——这些默认开启思考，漏判会走 30s 非流式 → 超时失败。
2. **关闭思考参数按厂商分支**（`remote-assembly.js` 目前统一发 `enable_thinking:false`）：
   - DashScope / SiliconFlow → `enable_thinking: false`
   - DeepSeek / 火山 → `thinking: { type: 'disabled' }`
   - GLM-5.3+ / Kimi K3 / MiniMax M3 → **无法关闭**，只能 `reasoning_effort: 'low'`
   - OpenRouter → `reasoning: { effort: 'low' }`
   → 需要扩展 `detectProvider()` 识别 bigmodel / moonshot / minimax / stepfun / volces / openrouter / opencode。
3. **`needsStreaming` 判据**（思考模型 + 未关闭）要继续保证；上表默认开启思考的模型都应走流式。
4. **默认值迁移**：`DEFAULT_CONFIG.model` / `imageModel` 改新模型时，老用户 storage 里存的是旧值，`applyValue` 会原样回填——需在 `options.js` 里对已下线 ID 做一次映射（如 `deepseek-chat → deepseek-flash`），否则下拉框显示空。
5. 更新 `AGENTS.md` 的「配置预设参考」章节（IMAG 8 条 / 思考正则 8 条 是文档里写死的数字，`tests/code-health.test.js` 也校验版本号）。

---

## 六、待你确认的 4 个决策点

1. 默认文本模型用哪家？（推荐 `deepseek-flash`：1M 上下文 + 视觉 + 低价格）
2. 默认图片模型换成 `kimi-k3.1-pro`，还是改用阿里/智谱（国内直连更稳）？
3. 是否把「翻译专用模型」（`qwen-mt-*`、`doubao-seed-translation`、`hunyuan-translation`）单独分一组？它们上下文通常很短（4K），适合短句/段落，不适合整页。
4. SiliconFlow 目录本次没验证（需 Key），要不要我拿一个 Key 去跑 `/v1/models` 补齐？

---

## 七、已采纳的落地（2026-12-02，v1.9.0）

用户决策：默认文本/图片模型都设为 `deepseek-flash`；翻译专用模型单开一组；去掉 SiliconFlow；
每家只保留当前一代、旧模型删除；OpenRouter / OpenCode 只留常用旗舰；
OpenAI 不进列表（只做兼容实现，走「自定义模型」）。

改动清单：

| 文件 | 改动 |
|------|------|
| `config.js` | 新增 `PROVIDER_BASE_URLS` / `PROVIDER_PRESETS` / `TEXT_MODEL_OPTIONS` / `LEGACY_MODEL_MAP` / `findModelOption()` / `migrateModelConfig()`；重写 `IMAGE_MODEL_OPTIONS` 与 `THINKING_MODEL_PATTERNS`；`detectProvider()` 扩到 12 家；`DEFAULT_CONFIG` 的 `model` / `imageModel` / 两个 base URL 改为 DeepSeek；`loadConfig()` 读时迁移旧模型 ID |
| `options.html` | `#model` 下拉与两处地址胶囊改为空容器（由 JS 按 config.js 渲染），去掉 OpenAI / SiliconFlow 选项 |
| `options.js` | 新增 `renderModelOptions()` / `renderPresetChips()` / `fillBaseUrlForModel()` / `toSelectableValue()`；选中模型自动回填所属 base URL；旧值迁移后渲染 |
| `remote-assembly.js` | 关闭思考按 `detectProvider` 分厂商（`thinking.type` / `reasoning_effort` / `reasoning.effort` / `/no_think` / `enable_thinking`） |
| `tests/config.test.js` | 清单完整性、死模型缺席、默认值一致、迁移 5 条规则、`detectProvider` 12 家 |
| `tests/remote-assembly.test.js` | 6 条分厂商关闭思考断言 + 翻译专用模型不误判思考 |
| `scripts/e2e/smoke.mjs` | 真实 Chrome 断言：下拉渲染项数/分组/无死模型/地址自动回填 |
| `manifest.json` / `AGENTS.md` | 版本 1.8.0 → 1.9.0；文档同步新清单与分厂商思考参数表 |

未进列表的（需要时用「自定义模型」手填）：OpenAI 全系、SiliconFlow 全系、
`GLM-OCR`（文档解析接口不同）、混元通用模型（平台迁移 TokenHub 中）、各厂商免费小模型。
