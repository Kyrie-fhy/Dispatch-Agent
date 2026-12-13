const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const baselinePath = path.join(__dirname, 'ratchet-baseline.json');
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const checkStaged = process.argv.includes('--staged');
const skipDocs = process.argv.includes('--skip-docs');
const distOnly = process.argv.includes('--dist-only');

const errors = [];
const tips = [];

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist' || entry.name === 'server-dist' || entry.name === 'node_modules' || entry.name === '.git') continue;
      walkFiles(full, predicate, out);
    } else if (predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function rel(filePath) {
  return path.relative(root, filePath).split(path.sep).join('/');
}

const distDir = path.join(root, 'code/dist');
function measureDistKb() {
  if (!fs.existsSync(path.join(distDir, 'app.json'))) return null;
  const dirBytes = dir => {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      total += entry.isDirectory() ? dirBytes(full) : fs.statSync(full).size;
    }
    return total;
  };
  return Number((dirBytes(distDir) / 1024).toFixed(1));
}

if (distOnly) {
  const distKb = measureDistKb();
  if (distKb === null) {
    console.error('缺少构建产物 code/dist/app.json，无法校验 distDirMaxKb');
    process.exit(1);
  }
  if (distKb > baseline.metrics.distDirMaxKb) {
    console.error(`棘轮指标超标 distDirMaxKb: 当前 code/dist 为 ${distKb} KB > 基线 ${baseline.metrics.distDirMaxKb} KB`);
    process.exit(1);
  }
  console.log(`构建产物体积棘轮通过：code/dist = ${distKb}/${baseline.metrics.distDirMaxKb} KB`);
  process.exit(0);
}

// 1. 文档本地链接检查（复用 scripts/check-docs.cjs）
if (!skipDocs) {
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'check-docs.cjs')], { cwd: root, stdio: 'pipe' });
  } catch (error) {
    const detail = (error.stderr || error.stdout || error.message || '').toString().trim();
    errors.push(`文档本地链接检查失败：${detail}`);
  }
}

// 2. WXSS 禁通配符 * 静态检查
const wxssFiles = walkFiles(path.join(root, 'code/miniprogram'), (_, name) => name.endsWith('.wxss'));
for (const file of wxssFiles) {
  const noComments = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  if (/\*/.test(noComments)) {
    errors.push(`WXSS 禁用通配符 *：${rel(file)}`);
  }
}

// 3. 源码级重模块依赖守卫（零编译替代运行期发现，对应红线 7.4-fix-1）
const unitsPath = path.join(root, 'code/miniprogram/core/units.ts');
if (!fs.existsSync(unitsPath)) {
  errors.push('缺少零依赖模块 code/miniprogram/core/units.ts');
} else {
  const unitsSource = fs.readFileSync(unitsPath, 'utf8');
  if (/^\s*(import|export\s+.*from)\b/m.test(unitsSource) || /\brequire\s*\(/.test(unitsSource)) {
    errors.push('code/miniprogram/core/units.ts 必须保持零外部依赖');
  }
  if (/\.normalize\s*\(/.test(unitsSource)) {
    errors.push('code/miniprogram/core/units.ts 禁止调用 String.prototype.normalize');
  }
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function extractRuntimeImports(filePath) {
  const source = stripComments(fs.readFileSync(filePath, 'utf8'));
  const specifiers = [];
  // 匹配 import ... from '...'（跳过纯 import type ...）与 export ... from '...'（跳过 export type ...）
  const esmPattern = /^\s*(import|export)\s+(?!type\b)[^;\n]*?\bfrom\s*(['"])([^'"]+)\2/gm;
  let match;
  while ((match = esmPattern.exec(source))) specifiers.push(match[3]);
  // 匹配副作用 import '...'
  const sideEffectPattern = /^\s*import\s*(['"])([^'"]+)\1/gm;
  while ((match = sideEffectPattern.exec(source))) specifiers.push(match[2]);
  // 匹配 require('...')
  const requirePattern = /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g;
  while ((match = requirePattern.exec(source))) specifiers.push(match[2]);
  return specifiers;
}

function resolveTsModule(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.ts`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function transitiveTsDeps(entryFile) {
  const visited = new Set();
  const queue = [entryFile];
  while (queue.length) {
    const current = queue.shift();
    for (const spec of extractRuntimeImports(current)) {
      const resolved = resolveTsModule(current, spec);
      if (!resolved || visited.has(resolved)) continue;
      visited.add(resolved);
      queue.push(resolved);
    }
  }
  return visited;
}

const forbiddenMiniprogramFiles = [
  path.join(root, 'code/miniprogram/core/catalog.ts'),
  path.join(root, 'code/miniprogram/core/pinyin.ts'),
];
for (const file of forbiddenMiniprogramFiles) {
  if (fs.existsSync(file)) {
    errors.push(`纯服务端重模块严禁放回小程序目录：${rel(file)}`);
  }
}

const serverRoot = path.join(root, 'code/server') + path.sep;
const forbiddenHeavyModules = new Set([
  path.join(root, 'code/server/catalog-core/catalog.ts'),
  path.join(root, 'code/server/catalog-core/pinyin.ts'),
]);
const pageEntries = [
  path.join(root, 'code/miniprogram/app.ts'),
  ...walkFiles(path.join(root, 'code/miniprogram/pages'), (_, name) => name.endsWith('.ts')),
].filter(file => fs.existsSync(file));

for (const entry of pageEntries) {
  const deps = transitiveTsDeps(entry);
  for (const dep of deps) {
    if (forbiddenHeavyModules.has(dep) || dep.startsWith(serverRoot)) {
      errors.push(`小程序入口禁止直接或传递引入服务端或重模块：${rel(entry)} -> ${rel(dep)}`);
    }
  }
}

// 4. 已执行 SQL 迁移 001～014 不可篡改校验
const migrationsDir = path.join(root, 'code/server/migrations');
for (const [filename, expectedHash] of Object.entries(baseline.immutableMigrations)) {
  const full = path.join(migrationsDir, filename);
  if (!fs.existsSync(full)) {
    errors.push(`已执行 SQL 迁移被删除或缺失：code/server/migrations/${filename}`);
    continue;
  }
  const actualHash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
  if (actualHash !== expectedHash) {
    errors.push(`已执行 SQL 迁移严禁修改：code/server/migrations/${filename}`);
  }
}

// 5. 棘轮基线校验（只许降不许升）
const allTsFiles = walkFiles(path.join(root, 'code'), (_, name) => name.endsWith('.ts'));
let tsFilesOver1000 = 0;
let tsFilesOver500 = 0;
let emptyCatches = 0;
const over1000List = [];
const emptyCatchList = [];

for (const file of allTsFiles) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.length === 0 ? 0 : (text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length);
  if (lines > 1000) {
    tsFilesOver1000 += 1;
    over1000List.push(`${rel(file)} (${lines})`);
  }
  if (lines > 500) {
    tsFilesOver500 += 1;
  }
  const emptyCatchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
  let match;
  while ((match = emptyCatchRe.exec(text))) {
    emptyCatches += 1;
    const lineNo = text.slice(0, match.index).split('\n').length;
    emptyCatchList.push(`${rel(file)}:${lineNo}`);
  }
}

const miniprogramTsFiles = walkFiles(path.join(root, 'code/miniprogram'), (_, name) => name.endsWith('.ts'));
let inlineWorkspaceRequests = 0;
for (const file of miniprogramTsFiles) {
  const text = fs.readFileSync(file, 'utf8');
  const matches = text.match(/(?<!function\s)\bworkspaceRequest<[^>]+>\s*\(/g) || [];
  inlineWorkspaceRequests += matches.length;
}

const currentMetrics = {
  tsFilesOver1000,
  tsFilesOver500,
  emptyCatches,
  inlineWorkspaceRequests,
};

function checkRatchet(key, actual, extra = '') {
  const limit = baseline.metrics[key];
  if (actual > limit) {
    errors.push(`棘轮指标超标 ${key}: 当前 ${actual} > 基线 ${limit}${extra ? `（${extra}）` : ''}`);
  } else if (actual < limit) {
    tips.push(`棘轮可下调 ${key}: 当前 ${actual} < 基线 ${limit}，请在同一 PR 同步调低 scripts/ratchet-baseline.json`);
  }
}

checkRatchet('tsFilesOver1000', tsFilesOver1000, over1000List.join(', '));
checkRatchet('tsFilesOver500', tsFilesOver500);
checkRatchet('emptyCatches', emptyCatches, emptyCatchList.join(', '));
checkRatchet('inlineWorkspaceRequests', inlineWorkspaceRequests);

const distKb = measureDistKb();
if (distKb !== null && distKb > baseline.metrics.distDirMaxKb) {
  errors.push(`棘轮指标超标 distDirMaxKb: 当前 code/dist 为 ${distKb} KB > 基线 ${baseline.metrics.distDirMaxKb} KB`);
}

// 6. 禁入库 / 禁暂存文件守卫（对齐 .mm-orchestrator.json 与 AGENTS.md）
const forbiddenFileRules = [
  { name: '项目指挥台禁入库', re: /^docs\/项目指挥台\.md$/ },
  { name: '当前任务进度禁入库', re: /^docs\/当前任务进度\.md$/ },
  { name: '商业货品总表禁入库', re: /全量227货品总表\.csv$/ },
  { name: '本地保密样本目录禁入库', re: /^tests\/fixtures\/s8-cases\.local(\/|$)/ },
  { name: '本地盲测样本禁入库', re: /^tests\/fixtures\/a1-heldout\.local\.json$/ },
  { name: '本地过程单/切片单禁入库', re: /^docs\/.*(切片单|交接单|修补单|启动单|任务单)\.md$/ },
  { name: '本地编排配置禁入库', re: /^\.mm-orchestrator\.json$/ },
  { name: '环境密钥文件禁入库', re: /(^|\/)\.env(\..+)?$/, allow: /(^|\/)\.env\.example$/ },
  { name: '构建产物禁入库', re: /^code\/(dist|server-dist)\// },
  { name: '本地缓存目录禁入库', re: /^\.cache\// },
];

function checkFileList(files, label) {
  for (const file of files) {
    if (!file) continue;
    for (const rule of forbiddenFileRules) {
      if (rule.allow && rule.allow.test(file)) continue;
      if (rule.re.test(file)) {
        errors.push(`${label}命中禁入库红线（${rule.name}）：${file}`);
      }
    }
  }
}

function gitLines(args) {
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return out.split('\n').map(line => line.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

const trackedFiles = gitLines(['ls-files']);
if (trackedFiles) checkFileList(trackedFiles, '已追踪文件');

if (checkStaged) {
  const stagedFiles = gitLines(['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
  if (stagedFiles) checkFileList(stagedFiles, '暂存文件');
}

if (errors.length > 0) {
  console.error('L0 静态门禁检查失败：');
  for (const item of errors) console.error(`  - ${item}`);
  process.exit(1);
}

const summary = [
  `WXSS(${wxssFiles.length})`,
  `页面入口(${pageEntries.length})`,
  `不可变迁移(${Object.keys(baseline.immutableMigrations).length})`,
  `>1000行=${currentMetrics.tsFilesOver1000}/${baseline.metrics.tsFilesOver1000}`,
  `>500行=${currentMetrics.tsFilesOver500}/${baseline.metrics.tsFilesOver500}`,
  `空catch=${currentMetrics.emptyCatches}/${baseline.metrics.emptyCatches}`,
  `内联API泛型=${currentMetrics.inlineWorkspaceRequests}/${baseline.metrics.inlineWorkspaceRequests}`,
  ...(distKb !== null ? [`dist=${distKb}/${baseline.metrics.distDirMaxKb}KB`] : []),
].join(' · ');

console.log(`L0 静态与棘轮门禁通过：${summary}`);
for (const tip of tips) console.log(`[提示] ${tip}`);
