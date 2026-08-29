const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { execSync, spawn } = require('child_process');
const path = require('path');

const APP_USER_MODEL_ID = 'com.electron.diskmate';
let win = null;

function isElevated() {
  if (process.platform !== 'win32') return true;
  try { execSync('net session', { stdio: 'ignore', windowsHide: true }); return true; }
  catch { return false; }
}

// 正式版通过 EXE 清单的 requireAdministrator 请求 UAC。不要在这里用
// PowerShell 启动另一个实例：异步提权失败时旧实现仍会退出，表现为“双击没反应”。
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  function createWindow() {
    win = new BrowserWindow({
      width: 1200, height: 800, minWidth: 980, minHeight: 640,
      title: 'DiskMate 磁盘管家',
      frame: false, autoHideMenuBar: true, backgroundColor: '#EEF2FB',
      icon: path.join(__dirname, 'logo.png'),
      webPreferences: { nodeIntegration: true, contextIsolation: false, spellcheck: false },
    });
    win.setMenuBarVisibility(false);

    // 快捷方式和 UAC 启动时的工作目录不固定，必须使用绝对路径。
    win.loadFile(path.join(__dirname, 'index.html')).catch(err => {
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
  ipcMain.handle('open-path', (e, p) => shell.openPath(p));
  ipcMain.handle('show-in-folder', (e, p) => shell.showItemInFolder(p));
  ipcMain.handle('open-external', (e, u) => shell.openExternal(u));
  ipcMain.handle('toggle-devtools', () => win && win.webContents.toggleDevTools());
  // 运行安装包并退出当前程序（用于应用内更新）
  ipcMain.handle('run-and-quit', (e, filePath) => {
    try { spawn(filePath, [], { detached: true, stdio: 'ignore' }).unref(); } catch (err) { return String(err); }
    setTimeout(() => app.quit(), 600);
    return 'ok';
  });
  ipcMain.on('win-min', () => win && win.minimize());
  ipcMain.on('win-max', () => win && (win.isMaximized() ? win.unmaximize() : win.maximize()));
  ipcMain.on('win-close', () => win && win.close());
}
