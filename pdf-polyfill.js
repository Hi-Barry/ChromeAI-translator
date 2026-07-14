// 为旧版 Chrome 提供 Math.sumPrecise 的兼容实现
// PDF.js v6.1.200 在解析复杂 PDF 时会用到该 API
(function () {
  'use strict';
  if (typeof Math.sumPrecise === 'function') return;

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
})();