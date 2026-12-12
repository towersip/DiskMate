import { readFile, readdir } from 'node:fs/promises';
import { Script } from 'node:vm';

// The whole app directory is embedded by Tauri. Reject stray files, including
// a leftover Electron installation, before starting a release build.
const scripts = ['util.js', 'ui.js', 'junk.js', 'renderer.js', 'scan.js', 'moves.js', 'updater.js'];
const assets = ['index.html', 'style.css', 'effects.css', 'logo.png', ...scripts];
const actual = await readdir('app');
const extra = actual.filter(name => !assets.includes(name));
if (extra.length) throw new Error('app/ 含有打包清单外的文件：' + extra.join(', '));
for (const name of assets) {
  if (!actual.includes(name)) throw new Error('缺少 app/' + name);
}
const source = await Promise.all(scripts.map(async name => {
  const code = await readFile('app/' + name, 'utf8');
  new Script(code, { filename: name });
  return code;
}));
new Script(source.join('\n;\n')); // Global names must also be unique across scripts.
console.log('DiskMate 界面资源检查通过');
