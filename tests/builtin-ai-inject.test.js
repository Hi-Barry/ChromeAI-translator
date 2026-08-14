/**
 * 本地 AI 注入脚本集成测试 — 模拟 files 注入后的 MAIN world 环境，
 * 验证 builtin-ai-inject.js 注册的 window.__aiTranslatorBuiltIn 主流程
 * （真实核函数 BuiltInAICore + 注入的 fake Translator API）
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { BuiltInAICore } = require('../builtin-ai-core.js');

/**
 * 构造 MAIN world 环境（window + Translator API fake + BuiltInAICore 全局），
 * 加载注入脚本，返回注册函数与清理函数（调用时仍解析全局，须在 fn 调用后清理）
 */
function loadInjectedWorld(translatorApi) {
  const prevWindow = globalThis.window;
  const prevCore = globalThis.BuiltInAICore;
  globalThis.window = { ai: {} };
  globalThis.BuiltInAICore = BuiltInAICore; // files 注入 builtin-ai-core.js 的效果
  if (translatorApi) globalThis.window.Translator = translatorApi;
  delete require.cache[require.resolve('../builtin-ai-inject.js')]; // 每次重跑注册
  require('../builtin-ai-inject.js');
  const fn = globalThis.window.__aiTranslatorBuiltIn;
  return {
    fn,
    cleanup: function () {
      globalThis.window = prevWindow;
      globalThis.BuiltInAICore = prevCore;
    }
  };
}

// ==================== 成功路径 ====================

test('成功翻译：逐行翻译并保留空行，返回 translation', async (t) => {
  const translatorApi = {
    create: async () => ({
      translate: async (line) => '译:' + line
    })
  };
  const { fn, cleanup } = loadInjectedWorld(translatorApi);
  t.after(cleanup);
  const result = await fn('Hello\n\nWorld', 'zh');
  assert.equal(result.translation, '译:Hello\n\n译:World');
});

test('逐行空值防御：translate 返回空串时回退原文行', async (t) => {
  const translatorApi = {
    create: async () => ({
      translate: async () => ''
    })
  };
  const { fn, cleanup } = loadInjectedWorld(translatorApi);
  t.after(cleanup);
  const result = await fn('KeepMe', 'zh');
  assert.equal(result.translation, 'KeepMe');
});

// ==================== 失败与诊断路径 ====================

test('API 不可用：返回 flags 指引错误', async (t) => {
  const { fn, cleanup } = loadInjectedWorld(null);
  t.after(cleanup);
  const result = await fn('Hello', 'zh');
  assert.ok(result.error.includes('chrome://flags/#translation-api'));
});

test('create 失败 + availability readily → 完整诊断报告', async (t) => {
  const translatorApi = {
    create: async () => { throw new Error('模型加载失败'); },
    availability: async () => 'readily'
  };
  const { fn, cleanup } = loadInjectedWorld(translatorApi);
  t.after(cleanup);
  const result = await fn('Hello', 'zh');
  assert.ok(result.error.includes('【技术诊断】'));
  assert.ok(result.error.includes('语言包显示已安装'));
});

test('create 失败 + availability downloadable → 语言包未安装提示', async (t) => {
  const translatorApi = {
    create: async () => { throw new Error('x'); },
    availability: async () => 'downloadable'
  };
  const { fn, cleanup } = loadInjectedWorld(translatorApi);
  t.after(cleanup);
  const result = await fn('Hello', 'zh');
  assert.ok(result.error.includes('离线翻译语言包未安装'));
});

test('availability 检查抛错 → 降级 check_failed 提示 flags', async (t) => {
  const translatorApi = {
    create: async () => { throw new Error('x'); },
    availability: async () => { throw new Error('broken'); }
  };
  const { fn, cleanup } = loadInjectedWorld(translatorApi);
  t.after(cleanup);
  const result = await fn('Hello', 'zh');
  assert.ok(result.error.includes('无法检查语言包状态'));
});
