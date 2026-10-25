/**
 * SSE 流解析模块 - 将 OpenAI 兼容流式响应的字节 chunk 序列解析为翻译内容
 *
 * 双模式加载：
 *  - 浏览器：background.js 用 importScripts 加载，top-level var 绑定为全局变量
 *  - 测试：node require（module.exports 分支）
 * 无 top-level chrome/DOM 依赖，纯逻辑。
 */

/**
 * 解析 SSE 字节流，累积 delta.content，忽略 reasoning_content 与注释行
 * @param {Uint8Array[]} chunks - 已读取的响应体 chunk 序列
 *   （调用方在检测到 [DONE] 后停止读取，此处的停止语义与 live 循环一致）
 * @returns {string} 累积的翻译内容（未 trim，由调用方处理）
 */
function parseSSEContent(chunks) {
  var decoder = new TextDecoder();
  var buffer = '';
  var content = '';
  var stopped = false;

  function consumeLine(line) {
    var trimmed = line.trim();
    // SSE 规范：data: 之后单个空格是可选的；网关两种写法都有
    if (trimmed.indexOf('data:') !== 0) return;
    var data = trimmed.substring(5).trimStart();
    if (data === '[DONE]') {
      stopped = true;
      return;
    }
    try {
      var json = JSON.parse(data);
      var delta = json.choices && json.choices[0] && json.choices[0].delta;
      if (delta && delta.content) {
        content += delta.content;
      }
    } catch (e) {
      // 跳过无法解析的 SSE 数据行
    }
  }

  for (var i = 0; i < chunks.length && !stopped; i++) {
    buffer += decoder.decode(chunks[i], { stream: true });
    var lines = buffer.split('\n');
    buffer = lines.pop(); // 保留可能不完整的最后一行
    for (var j = 0; j < lines.length && !stopped; j++) {
      consumeLine(lines[j]);
    }
  }

  // 流结束 flush：补齐结尾多字节字符（中文/emoji 跨 chunk 时）并处理最后一行
  buffer += decoder.decode();
  var tailLines = buffer.split('\n');
  for (var k = 0; k < tailLines.length && !stopped; k++) {
    consumeLine(tailLines[k]);
  }

  return content;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseSSEContent: parseSSEContent };
}
