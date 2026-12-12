const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const target = path.join(root, 'code/server-dist');
const buildInfo = path.join(root, '.cache/tsc/server.tsbuildinfo');
const clean = process.argv.includes('--clean');

if (clean) {
  fs.rmSync(target, { recursive: true, force: true });
  fs.rmSync(buildInfo, { force: true });
} else if (!fs.existsSync(path.join(target, 'server/main.js'))) {
  // 产物目录被清空但缓存残留时，删除 tsbuildinfo 以确保 tsc 完整重新输出
  fs.rmSync(buildInfo, { force: true });
}

fs.mkdirSync(path.dirname(buildInfo), { recursive: true });
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.server.json'], {
  cwd: root,
  stdio: 'inherit',
});
