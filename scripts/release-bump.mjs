import { readFileSync, writeFileSync } from 'node:fs';

const checking = process.argv[2] === '--check';
const arg = process.argv[checking ? 3 : 2] ?? '';
const version = arg.replace(/^v/, '');
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
    || (checking && arg !== 'v' + version)) {
  throw new Error(checking ? '发布标签须为 vX.Y.Z' : '用法：npm run release:bump -- 4.0.1');
}

// Check every manifest and both lockfiles before writing. Preserve unrelated formatting.
const targets = new Map([
  ['package.json', [/^([ \t]*"version"\s*:\s*")([^"]+)"/m]],
  ['package-lock.json', [
    /^([ \t]*"version"\s*:\s*")([^"]+)"/m,
    /("packages"\s*:\s*\{\s*""\s*:\s*\{[^{}]*?"version"\s*:\s*")([^"]+)"/,
  ]],
  ['src-tauri/tauri.conf.json', [/^([ \t]*"version"\s*:\s*")([^"]+)"/m]],
  ['src-tauri/Cargo.toml', [/(^\[package\][^[]*?^version\s*=\s*")([^"]+)"/m]],
  ['src-tauri/Cargo.lock', [/(^\[\[package\]\]\s+name = "diskmate"\s+version = ")([^"]+)"/m]],
]);
const changes = new Map();
for (const [file, patterns] of targets) {
  const path = new URL('../' + file, import.meta.url);
  const source = readFileSync(path, 'utf8');
  let updated = source;
  for (const pattern of patterns) {
    if (!pattern.test(updated)) throw new Error(`无法定位 ${file} 中的版本字段`);
    updated = updated.replace(pattern, (_, prefix) => `${prefix}${version}"`);
  }
  if (source !== updated) {
    if (checking) throw new Error(`${file} 与标签 ${arg} 不一致，请运行 npm run release:bump -- ${version}`);
    changes.set(path, updated);
  }
}
for (const [path, contents] of changes) writeFileSync(path, contents);
console.log(`DiskMate v${version} 的清单与锁文件版本一致`);
