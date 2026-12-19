/**
 * README 演示素材守卫
 *
 * 守住：
 *  - 中英文 README 引用的 GIF 都存在，且是 1000×712 的有效 GIF；
 *  - 两份 README 顶部先展示四大核心功能，且按「选区 → 划词 → 全文 → PDF」排，
 *    第一张固定是选区翻译（region.gif）；
 *  - 四支核心片的录屏 take 与输出文件一一对应（防止再把划词片贴上选区标签）；
 *  - 两份 README 共用同一套演示素材（4 支核心片 + 3 支补充片 + hero 总览）；
 *  - 单个 GIF 与全量素材控制体积，避免以后随手重录把仓库撑爆。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DEMOS_DIR = path.join(ROOT, 'docs', 'assets', 'demos');
const READMES = ['README.md', path.join('docs', 'README.zh-CN.md')];
const CORE = ['region.gif', 'selection.gif', 'page-translate.gif', 'pdf.gif'];
const EXPECTED = [
  'hero.gif',
  'region.gif',
  'selection.gif',
  'page-translate.gif',
  'pdf.gif',
  'image-translate.gif',
  'sidepanel.gif',
  'options.gif',
];
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

/** 从 Markdown 原文提取所有指向本地 GIF 的图片引用（Markdown 图片 + HTML <img>）。 */
function gifRefs(readmeRel) {
  const src = fs.readFileSync(path.join(ROOT, readmeRel), 'utf8');
  const refs = [];
  const mdRe = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const htmlRe = /<img\b[^>]*\bsrc=["']([^"']+)["']/gi;
  for (const re of [mdRe, htmlRe]) {
    let match;
    while ((match = re.exec(src))) {
      const value = match[1].trim();
      if (/\.gif$/i.test(value)) refs.push(value);
    }
  }
  return refs;
}

function resolveRef(readmeRel, ref) {
  assert.ok(!/^[a-z]+:/i.test(ref) && !ref.startsWith('//'), `演示 GIF 必须是仓库内相对路径：${ref}`);
  const abs = path.resolve(ROOT, path.dirname(readmeRel), ref);
  const rel = path.relative(DEMOS_DIR, abs);
  assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), `演示 GIF 应位于 docs/assets/demos/：${ref}`);
  return abs;
}

test('中英文 README 引用的演示 GIF 都存在且为 1000×712 的有效 GIF', () => {
  const resolvedSets = {};
  for (const readmeRel of READMES) {
    const refs = gifRefs(readmeRel);
    assert.ok(refs.length >= EXPECTED.length, `${readmeRel} 至少应引用 ${EXPECTED.length} 个演示 GIF（实际 ${refs.length}）`);
    const orderedNames = refs.map((ref) => path.basename(resolveRef(readmeRel, ref)));
    assert.strictEqual(
      orderedNames[0],
      'region.gif',
      `${readmeRel} 顶部主视觉应先是选区翻译（region.gif），不要把核心特色埋在其它演示后面`
    );
    assert.deepStrictEqual(
      orderedNames.slice(0, CORE.length),
      CORE,
      `${readmeRel} 前四张演示图应依次是四大核心功能：选区翻译 → 划词翻译 → 全文翻译 → PDF 翻译`
    );
    const absSet = new Set(refs.map((ref) => path.basename(resolveRef(readmeRel, ref))));
    resolvedSets[readmeRel] = absSet;
    for (const name of EXPECTED) {
      assert.ok(absSet.has(name), `${readmeRel} 缺少演示 GIF：${name}`);
    }
    for (const ref of refs) {
      const abs = resolveRef(readmeRel, ref);
      const stat = fs.statSync(abs);
      const size = stat.size;
      assert.ok(size > 0, `${ref} 不应为空文件`);
      assert.ok(size <= MAX_FILE_BYTES, `${ref} 体积 ${(size / 1024 / 1024).toFixed(2)}MB 超过单文件 ${MAX_FILE_BYTES / 1024 / 1024}MB 上限`);
      const header = fs.readFileSync(abs).subarray(0, 10);
      const signature = header.subarray(0, 6).toString('ascii');
      assert.ok(signature === 'GIF89a' || signature === 'GIF87a', `${ref} 不是有效 GIF（头为 ${signature}）`);
      const width = header.readUInt16LE(6);
      const height = header.readUInt16LE(8);
      assert.strictEqual(width, 1000, `${ref} 宽度应为 1000px`);
      assert.strictEqual(height, 712, `${ref} 高度应为 712px`);
    }
  }
  assert.deepStrictEqual(
    [...resolvedSets[READMES[0]]].sort(),
    [...resolvedSets[READMES[1]]].sort(),
    '中英文 README 应共用同一套演示 GIF'
  );
  for (const name of EXPECTED) {
    assert.ok(resolvedSets[READMES[0]].has(name), `README.md 缺少 ${name}`);
    assert.ok(resolvedSets[READMES[1]].has(name), `docs/README.zh-CN.md 缺少 ${name}`);
  }
});

test('docs/assets/demos 只包含 README 引用的演示 GIF，且总体积受控', () => {
  const files = fs.readdirSync(DEMOS_DIR).filter((f) => f.toLowerCase().endsWith('.gif')).sort();
  assert.deepStrictEqual(files, [...EXPECTED].sort(), '演示目录里的 GIF 应与 README 引用一一对应');
  const total = files.reduce((sum, f) => sum + fs.statSync(path.join(DEMOS_DIR, f)).size, 0);
  assert.ok(
    total <= MAX_TOTAL_BYTES,
    `演示素材总大小 ${(total / 1024 / 1024).toFixed(2)}MB 超过 ${MAX_TOTAL_BYTES / 1024 / 1024}MB 上限`
  );
});

test('演示管线的说明文档与关键实现存在', () => {
  for (const rel of [
    'scripts/demo/README.md',
    'scripts/demo/record.mjs',
    'scripts/demo/compose.py',
    'scripts/demo/lib/server.mjs',
    'scripts/demo/lib/cdp.mjs',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `缺少演示管线文件：${rel}`);
  }
});

test('四支核心演示片的输出文件与录屏 take 一一对应', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'demo', 'compose.py'), 'utf8');
  const clipBlock = (name) => {
    const start = src.indexOf(`    "${name}": {`);
    assert.ok(start >= 0, `compose.py 缺少片段：${name}`);
    const next = src.indexOf('\n    "', start + 10);
    return src.slice(start, next === -1 ? src.length : next);
  };

  const region = clipBlock('region');
  assert.match(region, /"file": "region\.gif"/, 'region 片段应输出 region.gif');
  assert.match(region, /"name": "region"/, 'region.gif 必须使用选区翻译的 region take');
  assert.doesNotMatch(region, /"name": "selection"/, '选区翻译主视觉不能混入划词 take');

  const selection = clipBlock('selection');
  assert.match(selection, /"file": "selection\.gif"/, 'selection 片段应输出 selection.gif');
  assert.match(selection, /"name": "selection"/, 'selection.gif 应使用划词翻译 take');

  const fullpage = clipBlock('fullpage');
  assert.match(fullpage, /"file": "page-translate\.gif"/, 'fullpage 片段应输出 page-translate.gif');
  assert.match(fullpage, /"name": "fullpage"/, 'page-translate.gif 应使用全文翻译 take');

  const pdf = clipBlock('pdf');
  assert.match(pdf, /"file": "pdf\.gif"/, 'pdf 片段应输出 pdf.gif');
  assert.match(pdf, /"name": "pdf-watermark"/, 'pdf.gif 应包含去水印 take');
  assert.match(pdf, /"name": "pdf-translate"/, 'pdf.gif 应包含 PDF 翻译 take');
});
