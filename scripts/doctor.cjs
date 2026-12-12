const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, 'ratchet-baseline.json'), 'utf8'));

const startedAt = performance.now();
const results = [];

function add(status, name, detail, hint) {
  results.push({ status, name, detail, hint });
}

function parseSemver(raw) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(raw ?? ''));
  return match ? match.slice(1).map(Number) : null;
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function runGit(args) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

function checkNodeVersion() {
  const requiredRaw = pkg.engines?.node ?? '>=18.15.0';
  const required = parseSemver(requiredRaw);
  const current = parseSemver(process.versions.node);
  if (!required || !current) {
    add('WARN', 'Node 版本', `当前 v${process.versions.node}（无法解析要求 ${requiredRaw}）`);
    return;
  }
  if (compareSemver(current, required) >= 0) {
    add('OK', 'Node 版本', `v${process.versions.node}（满足 ${requiredRaw}）`);
  } else {
    add('FAIL', 'Node 版本', `当前 v${process.versions.node} 低于要求 ${requiredRaw}`, '请升级 Node.js 至 18.15.0 及以上版本');
  }
}

function checkGitHooks() {
  const hooksPath = runGit(['config', '--get', 'core.hooksPath']);
  const requiredHooks = ['pre-commit', 'commit-msg', 'pre-push'];
  const missing = [];
  const notExecutable = [];
  for (const name of requiredHooks) {
    const full = path.join(root, '.githooks', name);
    if (!fs.existsSync(full)) {
      missing.push(name);
      continue;
    }
    try {
      fs.accessSync(full, fs.constants.X_OK);
    } catch {
      notExecutable.push(name);
    }
  }
  if (hooksPath === '.githooks' && missing.length === 0 && notExecutable.length === 0) {
    add('OK', 'Git 钩子', 'core.hooksPath = .githooks（pre-commit / commit-msg / pre-push 均已就绪）');
  } else {
    const reasons = [];
    if (hooksPath !== '.githooks') reasons.push(`core.hooksPath=${hooksPath || '未设置'}`);
    if (missing.length > 0) reasons.push(`缺少 ${missing.join(', ')}`);
    if (notExecutable.length > 0) reasons.push(`不可执行 ${notExecutable.join(', ')}`);
    add('WARN', 'Git 钩子', reasons.join('；'), '执行 npm run setup:hooks 启用本地钩子');
  }
}

function measureDirBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? measureDirBytes(full) : fs.statSync(full).size;
  }
  return total;
}

function checkDistArtifact() {
  const distDir = path.join(root, 'code/dist');
  const appJsonPath = path.join(distDir, 'app.json');
  const configPath = path.join(distDir, 'services/workspace-config.js');
  if (!fs.existsSync(appJsonPath)) {
    add('WARN', '小程序构建产物', 'code/dist 尚未构建（缺少 app.json）', '执行 npm run build 生成配送 MVP 产物');
    return;
  }
  let mode = 'S4 本地演示';
  let apiOrigin = '';
  try {
    const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
    const configSource = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    const deliveryMatch = /exports\.deliveryMvp\s*=\s*(true|false)/.exec(configSource);
    const originMatch = /exports\.apiOrigin\s*=\s*"([^"]+)"/.exec(configSource);
    if (originMatch) apiOrigin = originMatch[1];
    if (deliveryMatch?.[1] === 'true') {
      mode = '配送 MVP';
    } else if (Array.isArray(appJson.pages) && appJson.pages.length === 1 && appJson.pages[0] === 'pages/workspace/index') {
      mode = 'S5 微信工作区';
    }
  } catch {
    mode = '未知（app.json 解析失败）';
  }
  const distKb = Number((measureDirBytes(distDir) / 1024).toFixed(1));
  const limitKb = baseline.metrics.distDirMaxKb;
  const originNote = apiOrigin ? ` · apiOrigin=${apiOrigin}` : '';
  if (distKb > limitKb) {
    add('WARN', '小程序构建产物', `当前为「${mode}」· 体积 ${distKb}/${limitKb} KB（超棘轮基线）${originNote}`, '请排查重模块引入或执行 npm run build:clean');
  } else if (mode !== '配送 MVP') {
    add('WARN', '小程序构建产物', `当前为「${mode}」· 体积 ${distKb}/${limitKb} KB${originNote}`, '默认应留存配送 MVP，可执行 npm run build 切回');
  } else {
    add('OK', '小程序构建产物', `当前为「${mode}」· 体积 ${distKb}/${limitKb} KB${originNote}`);
  }
}

function probePort(port) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const done = outcome => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(outcome);
    };
    socket.setTimeout(500);
    socket.once('connect', () => done({ open: true }));
    socket.once('timeout', () => done({ open: false, code: 'TIMEOUT' }));
    socket.once('error', error => done({ open: false, code: error.code || 'ERROR' }));
  });
}

async function checkApiPort() {
  const rawPort = process.env.DISPATCH_API_PORT ?? '8787';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    add('WARN', '本地 API 端口', `DISPATCH_API_PORT=${rawPort} 无效`);
    return;
  }
  const probe = await probePort(port);
  if (probe.open) {
    add('WARN', `本地 API 端口 (${port})`, `127.0.0.1:${port} 当前已有监听进程（只读探测，未中止）`, '若需重新启动 serve:local，请确认现有进程归属');
  } else if (probe.code === 'ECONNREFUSED') {
    add('OK', `本地 API 端口 (${port})`, `127.0.0.1:${port} 空闲`);
  } else {
    add('WARN', `本地 API 端口 (${port})`, `127.0.0.1:${port} 探测返回 ${probe.code}`);
  }
}

function formatRedactedDbUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) return null;
    const host = parsed.hostname || 'unknown';
    const port = parsed.port || '5432';
    const db = parsed.pathname && parsed.pathname.length > 1 ? parsed.pathname.slice(1) : 'postgres';
    return `${host}:${port}/${db}`;
  } catch {
    return null;
  }
}

async function probePostgres(rawUrl) {
  const { Client } = require('pg');
  const client = new Client({
    connectionString: rawUrl,
    connectionTimeoutMillis: 2500,
    query_timeout: 2500,
  });
  try {
    await client.connect();
    const { rows } = await client.query('SELECT version() AS version');
    const versionText = String(rows[0]?.version ?? '').split(',')[0].trim();
    return { ok: true, version: versionText || '已连通' };
  } catch (error) {
    const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
    const name = error instanceof Error ? error.name : 'Error';
    return { ok: false, reason: code ? `${name}(${code})` : name };
  } finally {
    await client.end().catch(() => undefined);
  }
}

function detectPgDump() {
  const binDir = process.env.DISPATCH_TEST_PG_BIN?.trim();
  const cmd = binDir ? path.join(binDir, 'pg_dump') : 'pg_dump';
  try {
    const out = execFileSync(cmd, ['--version'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return out || '可用';
  } catch {
    return null;
  }
}

async function checkPostgresEnv() {
  const targets = [
    ['DISPATCH_TEST_ADMIN_URL', process.env.DISPATCH_TEST_ADMIN_URL],
    ['DISPATCH_DB_URL', process.env.DISPATCH_DB_URL],
  ];
  const configured = targets.filter(([, value]) => Boolean(value && value.trim()));
  const pgDump = detectPgDump();

  if (configured.length === 0) {
    const dumpNote = pgDump ? ` · ${pgDump}` : ' · 未检测到 pg_dump';
    add(
      'OK',
      'PostgreSQL 隔离环境',
      `未配置 DISPATCH_TEST_ADMIN_URL / DISPATCH_DB_URL（跳过连通探测${dumpNote}）`,
      '运行 npm run test:server 前可按 docs/S5本地联调.md 配置隔离 PG17 环境变量',
    );
    return;
  }

  for (const [envName, rawValue] of configured) {
    const safeTarget = formatRedactedDbUrl(rawValue);
    if (!safeTarget) {
      add('WARN', `PG 配置 (${envName})`, '连接串格式不是有效的 postgresql:// URL（已脱敏）');
      continue;
    }
    const probe = await probePostgres(rawValue);
    if (probe.ok) {
      add('OK', `PG 连通性 (${envName})`, `${safeTarget} · ${probe.version}${pgDump ? ` · ${pgDump}` : ''}`);
    } else {
      add('WARN', `PG 连通性 (${envName})`, `${safeTarget} 无法连接（${probe.reason}）`, '请确认隔离 PostgreSQL 实例已启动');
    }
  }
}

function parseWorktrees(raw) {
  const entries = [];
  let current = null;
  for (const line of raw.split('\n')) {
    if (!line.trim()) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    const spaceIdx = line.indexOf(' ');
    const key = spaceIdx === -1 ? line : line.slice(0, spaceIdx);
    const val = spaceIdx === -1 ? '' : line.slice(spaceIdx + 1).trim();
    if (key === 'worktree') {
      if (current) entries.push(current);
      current = { path: val, head: '', branch: '', detached: false };
    } else if (current) {
      if (key === 'HEAD') current.head = val.slice(0, 7);
      else if (key === 'branch') current.branch = val.replace(/^refs\/heads\//, '');
      else if (key === 'detached') current.detached = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

function isMergedIntoMain(ref) {
  if (!ref) return false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ref, 'main'], { cwd: root, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function checkWorktrees() {
  const raw = runGit(['worktree', 'list', '--porcelain']);
  if (!raw) {
    add('WARN', 'Git 工作树', '无法读取 git worktree list');
    return;
  }
  const hasMain = runGit(['rev-parse', '--verify', 'refs/heads/main']) !== null;
  const trees = parseWorktrees(raw);
  const stale = [];
  const summaryParts = [];

  trees.forEach((tree, index) => {
    const label = tree.branch || (tree.detached ? `detached@${tree.head}` : tree.head);
    const isPrimary = index === 0;
    let merged = false;
    if (!isPrimary && hasMain && tree.branch !== 'main') {
      merged = isMergedIntoMain(tree.branch || tree.head);
    }
    if (merged) stale.push({ ...tree, label });
    summaryParts.push(`${isPrimary ? '主' : '附加'}[${label} @ ${tree.head}]${merged ? '(已合入main)' : ''}`);
  });

  if (stale.length > 0) {
    const cleanupHint = stale
      .map(item => `git worktree remove "${item.path}"`)
      .join(' && ');
    add(
      'WARN',
      `Git 工作树 (${trees.length})`,
      `发现 ${stale.length} 个已合入 main 的陈旧工作树：${summaryParts.join(' · ')}`,
      `按需手工清理（脚本只读不自动删除）：${cleanupHint}`,
    );
  } else {
    add('OK', `Git 工作树 (${trees.length})`, `无已合入 main 的陈旧工作树：${summaryParts.join(' · ')}`);
  }
}

async function main() {
  checkNodeVersion();
  checkGitHooks();
  checkDistArtifact();
  await checkApiPort();
  await checkPostgresEnv();
  checkWorktrees();

  const elapsedMs = Math.round(performance.now() - startedAt);
  console.log(`Dispatch Agent 环境与工作树只读自检（耗时 ${elapsedMs}ms）：`);
  for (const item of results) {
    console.log(`  [${item.status}] ${item.name}: ${item.detail}`);
    if (item.hint) console.log(`         提示: ${item.hint}`);
  }

  const fails = results.filter(item => item.status === 'FAIL').length;
  const warns = results.filter(item => item.status === 'WARN').length;
  const oks = results.filter(item => item.status === 'OK').length;
  console.log(`自检汇总：通过 ${oks} · 提醒 ${warns} · 阻塞 ${fails}`);
  if (fails > 0) process.exitCode = 1;
}

main().catch(error => {
  console.error('doctor 自检执行异常：', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
