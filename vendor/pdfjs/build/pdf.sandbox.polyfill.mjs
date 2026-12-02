// PDF.js sandbox 包装：先给旧版 Chrome 补 Math.sumPrecise，再把上游的 QuickJSSandbox 透出去。
//
// 两个坑（都踩过，别改回去）：
//  1) 必须把 QuickJSSandbox 具名导出透出来。viewer.mjs 是这么用的：
//       import(sandboxBundleSrc).then(m => m.QuickJSSandbox(wasmUrl))
//     原先写成 `import './pdf.sandbox.mjs';`（只做副作用导入）→ 模块命名空间里
//     没有 QuickJSSandbox，PDF 表单脚本初始化直接报
//     "TypeError: pdfjsSandbox.QuickJSSandbox is not a function"。
//  2) 不能用静态 import 做补丁：ESM 的静态 import 在**本文件顶层代码之前**求值，
//     补丁永远晚一步。这里用惰性动态 import，保证 Math.sumPrecise 先就位。

if (typeof Math.sumPrecise === 'undefined') {
  Math.sumPrecise = function sumPrecise(values) {
    let sum = 0;
    let c = 0;
    for (const value of values) {
      const y = value - c;
      const t = sum + y;
      c = (t - sum) - y;
      sum = t;
    }
    return sum;
  };
}

/**
 * 与上游 pdf.sandbox.mjs 的导出同名同签名（它是个 async 工厂函数，不是 class）。
 * @param {string} wasmUrl - quickjs-eval.wasm 所在目录的绝对 URL
 * @returns {Promise<Object>} sandbox 实例
 */
export async function QuickJSSandbox(wasmUrl) {
  const mod = await import('./pdf.sandbox.mjs');
  return mod.QuickJSSandbox(wasmUrl);
}

export default { QuickJSSandbox };
