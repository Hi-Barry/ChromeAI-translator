// PDF.js worker 包装：先给旧版 Chrome 补 Math.sumPrecise，再加载真正的 worker 脚本。
//
// 注意：不能用静态 `import './pdf.worker.mjs'` —— ESM 的静态 import 会在本文件
// 顶层代码之前求值，补丁就晚于上游模块执行。这里用动态 import（不 await，
// 上游模块在我们这层顶层代码跑完之后才开始求值，补丁已就位）。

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

import('./pdf.worker.mjs').catch((err) => {
  // 包装层吞掉异常会让 worker 静默无响应，至少让错误可见
  console.error('[pdf.worker.polyfill] 加载 pdf.worker.mjs 失败', err);
});

