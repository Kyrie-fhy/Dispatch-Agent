const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'code/miniprogram');
const target = path.join(root, 'code/dist');
const buildInfo = path.join(root, '.cache/tsc/miniprogram.tsbuildinfo');

const s6 = process.argv.includes('--delivery-mvp');
const s5 = s6 || process.argv.includes('--wechat-workspace');
const clean = process.argv.includes('--clean');
const manifestOnly = process.argv.includes('--manifest-only');

const configuredOrigin = s5 && process.env.DISPATCH_MINIPROGRAM_API_ORIGIN;
let origin;
if (configuredOrigin) {
  const url = new URL(configuredOrigin);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.origin !== configuredOrigin) {
    throw new Error('请提供 HTTPS origin 或本机 HTTP origin（不含路径、账号和结尾斜杠）');
  }
  origin = url.origin;
}

function collectSourceOutputs(directory, expected) {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const location = path.join(directory, item.name);
    if (item.isDirectory()) {
      collectSourceOutputs(location, expected);
    } else {
      const relative = path.relative(source, location);
      if (item.name.endsWith('.ts')) {
        expected.add(relative.replace(/\.ts$/, '.js'));
      } else {
        expected.add(relative);
      }
    }
  }
}

function syncAssets(directory) {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const location = path.join(directory, item.name);
    if (item.isDirectory()) {
      syncAssets(location);
    } else if (!item.name.endsWith('.ts') && path.relative(source, location) !== 'app.json') {
      const output = path.join(target, path.relative(source, location));
      fs.mkdirSync(path.dirname(output), { recursive: true });
      let shouldCopy = true;
      if (fs.existsSync(output)) {
        const srcStat = fs.statSync(location);
        const dstStat = fs.statSync(output);
        if (srcStat.size === dstStat.size && srcStat.mtimeMs <= dstStat.mtimeMs) {
          shouldCopy = false;
        }
      }
      if (shouldCopy) fs.copyFileSync(location, output);
    }
  }
}

function pruneStaleOutputs(directory, expected) {
  if (!fs.existsSync(directory)) return;
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const location = path.join(directory, item.name);
    if (item.isDirectory()) {
      pruneStaleOutputs(location, expected);
      if (fs.readdirSync(location).length === 0) fs.rmdirSync(location);
    } else {
      const relative = path.relative(target, location);
      if (!expected.has(relative)) fs.unlinkSync(location);
    }
  }
}

if (manifestOnly) {
  if (!fs.existsSync(path.join(target, 'app.js'))) {
    throw new Error('缺少已编译产物 code/dist/app.js，请先执行一次完整构建（npm run build）');
  }
} else {
  if (clean) {
    fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(buildInfo, { force: true });
  } else if (!fs.existsSync(path.join(target, 'app.js'))) {
    // 产物目录被清空但缓存残留时，删除 tsbuildinfo 以确保 tsc 完整重新输出
    fs.rmSync(buildInfo, { force: true });
  }
  fs.mkdirSync(path.dirname(buildInfo), { recursive: true });
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc')], { cwd: root, stdio: 'inherit' });
  syncAssets(source);
  const expected = new Set();
  collectSourceOutputs(source, expected);
  pruneStaleOutputs(target, expected);
}

const app = JSON.parse(fs.readFileSync(path.join(source, 'app.json'), 'utf8'));
if (s5) {
  if (s6) {
    const tabs = [
      { pagePath: 'pages/agent/index', text: '助手' },
      { pagePath: 'pages/trip-picking/index', text: '取货' },
      { pagePath: 'pages/trip-delivery/index', text: '送货' },
      { pagePath: 'pages/history/index', text: '历史' },
      { pagePath: 'pages/profile/index', text: '我的' },
    ];
    app.pages = [...tabs.map(tab => tab.pagePath), 'pages/workspace/index', 'pages/customers/index', 'pages/catalog/index'];
    app.tabBar.list = tabs;
  } else {
    app.pages = ['pages/workspace/index'];
    delete app.tabBar;
  }
}
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(path.join(target, 'app.json'), `${JSON.stringify(app, null, 2)}\n`);

const workspaceConfigPath = path.join(target, 'services/workspace-config.js');
fs.mkdirSync(path.dirname(workspaceConfigPath), { recursive: true });
fs.writeFileSync(
  workspaceConfigPath,
  `"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.apiOrigin = ${JSON.stringify(origin ?? 'http://127.0.0.1:8787')};\nexports.deliveryMvp = ${s6};\n`,
);

for (const page of app.pages) {
  for (const extension of ['js', 'json', 'wxml', 'wxss']) {
    if (!fs.existsSync(path.join(target, `${page}.${extension}`))) throw new Error(`缺少页面文件 ${page}.${extension}`);
  }
}
console.log(`${s6 ? 'S6 配送 MVP' : s5 ? 'S5 微信工作区' : 'S4 本地演示'} ${manifestOnly ? '清单与页面资源' : 'TypeScript 编译及小程序页面资源'}检查通过。`);
