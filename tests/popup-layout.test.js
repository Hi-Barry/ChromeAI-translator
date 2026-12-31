/**
 * 弹窗布局回归守卫（issue #19 / spec #99）
 *
 * 旧实现用源码正则断言 content.js 不写 inline display、CSS 是否含 flex/overflow-y/
 * min-height 以及模板是否含头像字符串。按规格 #99 Testing Decisions，源码级守卫只保留
 * 架构红线，这些布局/样式契约改为真实浏览器计算样式断言（scripts/e2e/smoke.mjs）：
 *  - .ai-translator-popup computed display === flex
 *  - .translated-text computed overflow-y === auto 且 min-height === 0px
 *  - 弹窗内不存在 .translator-avatar；.translator-src margin-left === 0px
 *  - 页面注入脚本不得用内联 display 覆盖样式表（由 e2e 拖拽/滚动布局断言间接验证）
 */
