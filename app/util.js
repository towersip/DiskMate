/* WebView2 只加载本地脚本。启动时先从原配置目录恢复设置。 */
const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const $ = s => document.querySelector(s);
const $$ = s => document.querySelectorAll(s);
const path = {
  join: (...parts) => parts.join('\\').replace(/([^\\])[\\/]+/g, '$1\\'),
  basename: p => p.split(/[\\/]/).pop(),
  dirname: p => p.slice(0, Math.max(3, p.lastIndexOf('\\'))),
  parse: p => ({ root: p.match(/^[a-z]:[\\/]/i)?.[0] || '' }),
};
const desktop = {
  pickFolder: title => invoke('pick_folder', { title }),
  pickFiles: title => invoke('pick_files', { title }),
  showInFolder: path => invoke('explore', { path, select: true }),
  openPath: path => invoke('explore', { path, select: false }),
  openExternal: url => invoke('open_external', { url }),
};
const exists = path => invoke('exists', { path });
const listNames = dir => invoke('list_names', { dir });
async function recycleFiles(paths) {
  const removed = await invoke('recycle', { paths });
  return { ok: removed.length, fail: paths.length - removed.length, removed };
}

let PROGRAM_DATA, DM_DIR, MOVES_FILE, WIN_DIR, SYS_DRIVE, APPDATA, TEMP;
let config, system, writing = Promise.resolve();
function loadConfig() { return structuredClone(config); }
function saveConfig(next) {
  config = structuredClone(next);
  const snapshot = config;
  const saved = writing.then(() => invoke('save_config', { config: snapshot }));
  writing = saved.catch(err => ui.toast('设置保存失败：' + esc(err), 'error'));
  return saved;
}

async function systemTask(action, params = {}) {
  try {
    return await invoke('system_task', { action, params });
  } catch (e) {
    return { code: 1, out: String(e), stderr: String(e), stdout: '' };
  }
}
function fmt(b) {
  if (b == null || b < 0) return '…';
  if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
  if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
  if (b >= 1024) return Math.round(b / 1024) + ' KB';
  return b + ' B';
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function parseJsonArray(text) {
  try {
    const value = JSON.parse(text.trim());
    return Array.isArray(value) ? value : value ? [value] : [];
  } catch { return []; }
}

async function start() {
  const init = await invoke('bootstrap');
  ({ PROGRAM_DATA, DM_DIR, MOVES_FILE, WIN_DIR, SYS_DRIVE, APPDATA, TEMP, config, system } = init);
  for (const src of ['ui.js', 'junk.js', 'renderer.js', 'scan.js', 'moves.js', 'updater.js']) {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.onload = resolve;
      script.onerror = () => reject(new Error('无法加载 ' + src));
      document.body.appendChild(script);
    });
  }
  ui.stagger($('#page-home'));
  document.body.removeAttribute('inert');
}
start().catch(error => {
  document.body.removeAttribute('inert');
  document.body.textContent = 'DiskMate 初始化失败：' + error;
});
