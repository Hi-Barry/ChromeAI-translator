/**
 * SSE 流解析模块 - 将 OpenAI 兼容流式响应的字节 chunk 序列解析为翻译内容
 *
 * interface:
 *   - createSSEParser({ onDelta, onReasoning }) → 增量接口（**唯一的事件处理实现**）
 *       自己维护 TextDecoder 与未完成行缓冲，逐片解析、逐事件回调增量：
 *         push(chunk)   喂入一个 Uint8Array（可跨 chunk 切断行/多字节字符）
 *         end()         冲刷解码器与结尾无换行的最后一行，返回累积文本
 *         text()        当前累积文本（未 trim）
 *         isStopped()  是否已遇到 [DONE]（之后 push 全部忽略）
 *       onReasoning 收到推理增量（reasoning_content / reasoning），**不参与累积**：
 *       推理原文不进结果区，只用于驱动「思考中 · Ns」计时（由上层决定怎么用）。
 *   - parseSSEContent(chunks) → 整批接口（既有契约），内部委托 createSSEParser，
 *       与增量实现在同一套行/事件处理逻辑上，避免两份解析器漂移
 *
 * 双模式加载：
 *  - 浏览器：background.js 用 importScripts 加载，top-level var 绑定为全局变量
 *  - 测试：node require（module.exports 分支）
 * 无 top-level chrome/DOM 依赖，纯逻辑。
 */

/**
 * 增量 SSE 解析器
 * @param {{onDelta?: function(string): void, onReasoning?: function(string): void}} [handlers]
 *   onDelta 收到每个 delta.content（非空）；onReasoning 收到每个推理增量（非空，不累积）
 * @returns {{push: function(Uint8Array): void, end: function(): string,
 *            text: function(): string, isStopped: function(): boolean}}
 */
function createSSEParser(handlers) {
  var onDelta = handlers && typeof handlers.onDelta === 'function' ? handlers.onDelta : null;
  var onReasoning = handlers && typeof handlers.onReasoning === 'function' ? handlers.onReasoning : null;
  var decoder = new TextDecoder();
  var buffer = '';
  var content = '';
  var stopped = false;

  /** 处理一行 SSE：解析 data: 负载；[DONE] 置停止位；delta.content 累积并回调；
   *  推理字段（reasoning_content / reasoning）只回调、不累积 */
  function consumeLine(line) {
    var trimmed = line.trim();
    // SSE 规范：data: 之后单个空格是可选的；网关两种写法都有
    if (trimmed.indexOf('data:') !== 0) return;
    var data = trimmed.substring(5).trimStart();
    if (data === '[DONE]') {
      stopped = true;
      return;
    }
    var delta;
    try {
      var json = JSON.parse(data);
      delta = json.choices && json.choices[0] && json.choices[0].delta;
    } catch (e) {
      // 跳过无法解析的 SSE 数据行
      return;
    }
    if (!delta) return;
    // 推理增量：只交给计时器，绝不进入累积文本（结果区不渲染推理原文）
    var reasoning = delta.reasoning_content || delta.reasoning;
    if (reasoning && onReasoning) onReasoning(reasoning);
    if (!delta.content) return;
    content += delta.content;
    if (onDelta) onDelta(delta.content);
  }

  /** 处理缓冲区里的完整行，保留可能不完整的最后一段 */
  function drainCompleteLines() {
    var lines = buffer.split('\n');
    buffer = lines.pop();
    for (var i = 0; i < lines.length && !stopped; i++) {
      consumeLine(lines[i]);
    }
  }

  function push(chunk) {
    if (stopped) return;
    buffer += decoder.decode(chunk, { stream: true });
    drainCompleteLines();
  }

  function end() {
    if (!stopped) {
      // 流结束 flush：补齐结尾多字节字符（中文/emoji 跨 chunk 时）并处理最后一行
      buffer += decoder.decode();
      var tailLines = buffer.split('\n');
      buffer = '';
      for (var i = 0; i < tailLines.length && !stopped; i++) {
        consumeLine(tailLines[i]);
      }
    }
    return content;
  }

  return {
    push: push,
    end: end,
    text: function () { return content; },
    isStopped: function () { return stopped; }
  };
}

/**
 * 解析 SSE 字节流，累积 delta.content，忽略 reasoning_content 与注释行
 * @param {Uint8Array[]} chunks - 已读取的响应体 chunk 序列
 *   （调用方在检测到 [DONE] 后停止读取，此处的停止语义与 live 循环一致）
 * @returns {string} 累积的翻译内容（未 trim，由调用方处理）
 */
function parseSSEContent(chunks) {
  var parser = createSSEParser();
  for (var i = 0; i < chunks.length; i++) {
    parser.push(chunks[i]);
    if (parser.isStopped()) break;
  }
  return parser.end();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseSSEContent: parseSSEContent, createSSEParser: createSSEParser };
}
