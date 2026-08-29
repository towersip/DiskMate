const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { execSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const APP_USER_MODEL_ID = 'com.electron.diskmate';
let win = null;

// 自动化回归与便携场景可使用独立的 Chromium 配置目录，避免和已安装实例抢单实例锁。
if (process.env.DISKMATE_USER_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.DISKMATE_USER_DATA_DIR));
}

function isElevated() {
  if (process.platform !== 'win32') return true;
  try { execSync('net session', { stdio: 'ignore', windowsHide: true }); return true; }
  catch { return false; }
}

function trustedHttpsUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' ? url.toString() : null;
  } catch { return null; }
}

function trustedUpdateInstaller(filePath) {
  try {
    const resolved = path.resolve(String(filePath));
    const tempRoot = path.resolve(os.tmpdir()) + path.sep;
    if (!resolved.toLowerCase().startsWith(tempRoot.toLowerCase())) return null;
    if (!/^DiskMate-Setup-[A-Za-z0-9._-]+\.exe$/i.test(path.basename(resolved))) return null;
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size < 1024 * 1024) return null;
    const fd = fs.openSync(resolved, 'r');
    try {
      const header = Buffer.alloc(2);
      fs.readSync(fd, header, 0, 2, 0);
      if (header.toString('ascii') !== 'MZ') return null;
    } finally { fs.closeSync(fd); }
    return resolved;
  } catch { return null; }
}

// 正式版通过 EXE 清单的 requireAdministrator 请求 UAC。不要在这里用
// PowerShell 启动另一个实例：异步提权失败时旧实现仍会退出，表现为“双击没反应”。
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  function createWindow() {
    const indexPath = path.join(__dirname, 'index.html');
    const indexUrl = pathToFileURL(indexPath).toString();
    win = new BrowserWindow({
      width: 1200, height: 800, minWidth: 980, minHeight: 640,
      title: 'DiskMate 磁盘管家',
      frame: false, autoHideMenuBar: true, backgroundColor: '#EEF2FB',
      icon: path.join(__dirname, 'logo.png'),
      webPreferences: { nodeIntegration: true, contextIsolation: false, spellcheck: false },
    });
    win.setMenuBarVisibility(false);
    win.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, targetUrl) => {
      if (targetUrl.split('#')[0] !== indexUrl) event.preventDefault();
    });

    // 快捷方式和 UAC 启动时的工作目录不固定，必须使用绝对路径。
    win.loadFile(indexPath).catch(err => {
      dialog.showErrorBox('DiskMate 启动失败', `无法加载程序界面：\n${err.message}`);
    });
    win.on('closed', () => { win = null; });
    win.on('maximize', () => win && win.webContents.send('win-state', true));
    win.on('unmaximize', () => win && win.webContents.send('win-state', false));
    // F12 / Ctrl+Shift+I 打开开发者工具（方便调试与实时修改界面），Ctrl+R 刷新
    win.webContents.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown') return;
      const k = (input.key || '').toLowerCase();
      if (k === 'f12' || (input.control && input.shift && k === 'i')) { win.webContents.toggleDevTools(); }
      else if (input.control && k === 'r') { win.webContents.reloadIgnoringCache(); }
    });
  }

  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(createWindow).catch(err => {
    dialog.showErrorBox('DiskMate 启动失败', err.message);
    app.quit();
  });

  ipcMain.handle('pick-folder', async (e, title) => {
    const r = await dialog.showOpenDialog(win, { title: title || '选择目录', properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('pick-files', async (e, title) => {
    const r = await dialog.showOpenDialog(win, { title: title || '选择文件', properties: ['openFile', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('is-admin', () => isElevated());
  ipcMain.handle('open-path', (e, p) => {
    if (typeof p !== 'string' || !p.trim()) return '路径无效';
    const resolved = path.resolve(String(p || ''));
    return fs.existsSync(resolved) ? shell.openPath(resolved) : '路径不存在';
  });
  ipcMain.handle('show-in-folder', (e, p) => {
    if (typeof p !== 'string' || !p.trim()) return '路径无效';
    const resolved = path.resolve(String(p || ''));
    if (!fs.existsSync(resolved)) return '路径不存在';
    shell.showItemInFolder(resolved);
    return '';
  });
  ipcMain.handle('open-external', (e, u) => {
    const url = trustedHttpsUrl(u);
    return url ? shell.openExternal(url).then(() => '').catch(err => String(err)) : '已拦截非 HTTPS 链接';
  });
  ipcMain.handle('toggle-devtools', () => win && win.webContents.toggleDevTools());
  // 运行安装包并退出当前程序（用于应用内更新）
  ipcMain.handle('run-and-quit', (e, filePath) => {
    const installer = trustedUpdateInstaller(filePath);
    if (!installer) return '安装包路径或文件格式无效';
    try { spawn(installer, [], { detached: true, stdio: 'ignore' }).unref(); } catch (err) { return String(err); }
    setTimeout(() => app.quit(), 600);
    return 'ok';
  });
  ipcMain.on('win-min', () => win && win.minimize());
  ipcMain.on('win-max', () => win && (win.isMaximized() ? win.unmaximize() : win.maximize()));
  ipcMain.on('win-close', () => win && win.close());
}
