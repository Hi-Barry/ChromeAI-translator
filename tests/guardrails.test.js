/**
 * 机械规则层守卫 — 防止"已经修过的问题"以文本形式回流
 *
 * 本次审计的真实教训：
 * - 48 处无门控 console.log（其中一处把用户选中文本打进被访问网站的 console）
 * - AGENTS.md 里会腐烂的数字（行数、文件数、版本号）反复与实现偏离
 * 这些都能被确定性检查捕获，不该靠"记得"。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

/** 运行期会注入页面的脚本：日志必须走 debugLog，避免把内部信息/用户文本写进宿主页面 */
const RUNTIME_SCRIPTS = ['content.js', 'page-translate.js', 'image-translate.js', 'background.js'];

test('运行期脚本不得直接使用 console.log（必须经 debugLog）', () => {
  const offenders = [];
  RUNTIME_SCRIPTS.forEach((file) => {
    const src = read(file);
    src.split('\n').forEach((line, i) => {
      // 允许注释里提到 console.log
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (/console\.log\s*\(/.test(line)) offenders.push(`${file}:${i + 1}`);
    });
  });
  assert.deepStrictEqual(offenders, [], `请改用 debugLog(...)：${offenders.join(', ')}`);
});

test('debugLog 只在 config.js 里实现一次', () => {
  const files = fs.readdirSync(ROOT).filter((f) => f.endsWith('.js'));
  const definers = files.filter((f) => /function\s+debugLog\s*\(/.test(read(f)));
  assert.deepStrictEqual(definers, ['config.js'], `debugLog 应只在 config.js 定义，实际: ${definers.join(', ')}`);
});

test('AGENTS.md 不得包含会腐烂的行数/文件数统计', () => {
  const doc = read('AGENTS.md');
  const offenders = doc
    .split('\n')
    .map((line, i) => ({ line, no: i + 1 }))
    .filter(({ line }) => /\|\s*~?\d{2,5}\s*\|/.test(line) || /~\d+\s*(行|文件)/.test(line));
  assert.deepStrictEqual(offenders.map((o) => `${o.no}: ${o.line.trim().slice(0, 60)}`), [],
    '文档里不要写行数/文件数，改成职责描述或指向代码');
});

test('AGENTS.md 的存储键清单指向代码而不是复制键表', () => {
  const doc = read('AGENTS.md');
  assert.match(doc, /DEFAULT_CONFIG/, '存储键清单必须指向 config.js 的 DEFAULT_CONFIG');
  assert.match(doc, /CACHE_STORAGE_KEY/, '缓存键必须指向 config.js 的 CACHE_STORAGE_KEY');
});

test('AGENTS.md 明确要求 UI 结论来自实测', () => {
  const doc = read('AGENTS.md');
  assert.match(doc, /scripts\/e2e/, '文档必须指向浏览器冒烟测试');
  assert.match(doc, /不得只凭阅读 CSS|必须来自实测/, '文档必须禁止仅凭 CSS 阅读下 UI 结论');
});

test('CI 必跑单元测试，且发布包排除 tests/ 与 scripts/', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /node --test/, 'CI 必须运行 node --test');
  const release = read('.github/workflows/release.yml');
  assert.match(release, /"tests\/\*"/, '发布包必须排除 tests/');
  assert.match(release, /"scripts\/\*"/, '发布包必须排除 scripts/');
});

test('.gitignore 覆盖本仓库的本地噪声', () => {
  const ignore = read('.gitignore');
  ['.pi-session/', '.pi-loop.json.lock', 'nul', 'node_modules/'].forEach((entry) => {
    assert.ok(ignore.includes(entry), `.gitignore 缺少 ${entry}`);
  });
});

test('Maestro 仓库身份已提交，生成的索引不入库', () => {
  const identity = read('.workflow/repository.json');
  const parsed = JSON.parse(identity);
  assert.strictEqual(parsed.schema_version, 'repository-identity/1.0', '仓库身份 schema 不正确');
  assert.ok(parsed.repo_id, '缺少 repo_id');
  const ignore = read('.gitignore');
  assert.ok(ignore.includes('.workflow/kg/'), '.gitignore 必须忽略 .workflow/kg/（生成的索引库）');
  assert.ok(ignore.includes('.workflow/search-cache.json'), '.gitignore 必须忽略搜索缓存');
  assert.ok(ignore.includes('.workflow/sessions/'), '.gitignore 必须忽略会话快照');
  // 知识条目是仓库资产，必须可提交（不能被 .workflow 规则整体忽略）
  assert.ok(!/^\.workflow\/$/m.test(ignore), '.gitignore 不得整体忽略 .workflow/');
});
