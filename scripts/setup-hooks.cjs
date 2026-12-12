const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const hooksDir = path.join(root, '.githooks');

for (const name of ['pre-commit', 'commit-msg', 'pre-push']) {
  const file = path.join(hooksDir, name);
  if (!fs.existsSync(file)) throw new Error(`缺少 Git 钩子脚本：.githooks/${name}`);
  fs.chmodSync(file, 0o755);
}

execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: root, stdio: 'inherit' });
console.log('已启用仓库 Git 钩子（core.hooksPath = .githooks：pre-commit / commit-msg / pre-push）。');
