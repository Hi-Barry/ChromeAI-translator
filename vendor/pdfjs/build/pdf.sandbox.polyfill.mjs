// 为旧版 Chrome 提供 Math.sumPrecise 的兼容实现，再加载真正的 PDF.js sandbox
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

import './pdf.sandbox.mjs';