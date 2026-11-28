/**
 * Toast 模块 —— 页面内轻提示的唯一实现
 *
 * 之前 page-translate.js 与 image-translate.js 各抄了一份 ~35 行的 showToast，
 * 共用 #ai-translate-toast 这个 id，行为已经分叉（动画/类型只有红蓝两种）。
 * 现在收敛为单份实现：类型映射真实生效（软糖糖果色胶囊：info 天蓝 / warn 南瓜橙 / error 玫红）。
 *
 * interface: Toast.show(message, type)
 *   - type: 'info' | 'warn' | 'error'，缺省 'info'
 *   - 单例：同一时刻只保留一条提示，新提示替换旧提示并重置 5s 计时
 *
 * 双模式加载：浏览器 top-level var 全局，node require（module.exports）。
 * 无 top-level chrome/DOM 依赖（DOM 仅在 show() 调用时访问）。
 */

var Toast = (function () {
  var ELEMENT_ID = 'ai-translate-toast';
  var DURATION_MS = 5000;

  // 类型 → 主色（软糖糖果色，均与白字保持 ≥4.5:1 对比度；玻璃主题用作描边/文字色）
  var TYPE_COLORS = {
    info: '#0C7FB0',
    warn: '#D9621A',
    error: '#D6336C'
  };

  // 两套主题的外观：candy 实色胶囊 / glass 白玻璃胶囊（描边用类型主色）
  var THEME_STYLES = {
    candy: function (accent) {
      return {
        background: accent,
        color: '#fff',
        border: 'none',
        boxShadow: '0 16px 36px -12px rgba(43, 45, 66, 0.45)'
      };
    },
    glass: function (accent) {
      return {
        background: 'rgba(255, 255, 255, 0.86)',
        color: '#1e1b4b',
        border: '2px solid ' + accent,
        boxShadow: '0 14px 34px -10px rgba(49, 46, 129, 0.5)',
        backdropFilter: 'blur(20px) saturate(180%)',
        WebkitBackdropFilter: 'blur(20px) saturate(180%)'
      };
    }
  };

  var currentTheme = 'candy';
  var hideTimer = null;

  /**
   * 设置主题（'candy' | 'glass'）；由各内容脚本在读取/监听配置时调用
   * @param {string} theme
   */
  function setTheme(theme) {
    if (theme === 'glass' || theme === 'candy') currentTheme = theme;
  }

  /**
   * 显示一条提示
   * @param {string} message - 提示文案（纯文本，innerHTML 不参与，避免注入）
   * @param {string} [type] - 'info' | 'warn' | 'error'
   */
  function show(message, type) {
    var accent = TYPE_COLORS[type] || TYPE_COLORS.info;
    var themed = (THEME_STYLES[currentTheme] || THEME_STYLES.candy)(accent);

    var existing = document.getElementById(ELEMENT_ID);
    if (existing) existing.remove();
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }

    var toast = document.createElement('div');
    toast.id = ELEMENT_ID;
    toast.textContent = message;
    Object.assign(toast.style, {
      position: 'fixed',
      bottom: '80px',
      right: '20px',
      padding: '10px 18px',
      borderRadius: '999px',
      fontSize: '13px',
      fontWeight: '700',
      zIndex: '2147483647',
      fontFamily: '-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif',
      maxWidth: '320px',
      wordBreak: 'break-word',
      animation: 'ai-translate-menu-in 0.2s ease-out'
    }, themed);
    document.documentElement.appendChild(toast);

    hideTimer = setTimeout(function () {
      if (toast.parentNode) toast.remove();
      hideTimer = null;
    }, DURATION_MS);
  }

  return {
    show: show,
    setTheme: setTheme,
    TYPE_COLORS: TYPE_COLORS
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Toast: Toast };
}
