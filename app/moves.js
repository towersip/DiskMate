/* 搬家记录由 Rust 读写。前端只提交选中的应用路径和用户确认的目的地。 */
const mv = { apps: [], moved: [], sel: -1, selMoved: -1, scan: null, sortBySize: false };
let mvLoaded = false;

async function mvLoadMoved() {
  try {
    mv.moved = await invoke('move_records');
    $('#mv-moved tbody').innerHTML = mv.moved.map((r, i) => `
      <tr data-idx="${i}">
        <td>${esc(r.name)}</td><td class="num">${fmt(r.size)}</td>
        <td class="dim" title="${esc(r.source)}">${esc(r.source)}</td>
        <td class="dim" title="${esc(r.target)}">${esc(r.target)}</td>
        <td class="dim">${esc(r.movedAt)}</td>
      </tr>`).join('');
    mv.selMoved = -1;
  } catch (e) {
    ui.toast(esc(e), 'error', 5000);
  }
}

function mvRenderApps() {
  const apps = mv.sortBySize ? [...mv.apps].sort((a, b) => b.size - a.size) : mv.apps;
  $('#mv-table tbody').innerHTML = apps.map(a => `
    <tr data-idx="${a.index}">
      <td title="${esc(a.name)}">${esc(a.name)}</td>
      <td class="dim">${esc(a.version)}</td>
      <td class="num" data-col="size">${fmt(a.size)}</td>
      <td>${a.junction ? '<span class="tag green">已联接</span>' : ''}</td>
      <td class="dim" title="${esc(a.loc)}">${esc(a.loc)}</td>
    </tr>`).join('');
  mv.sel = -1;
}

async function mvLoadApps() {
  stopScan(mv.scan);
  const scan = mv.scan = {};
  const status = $('#mv-status');
  status.textContent = '正在读取已安装应用…';
  mv.apps = [];
  mvRenderApps();
  await mvLoadMoved();
  try {
    const apps = await invoke('installed_apps');
    if (scan.stop) return;
    const target = $('#mv-target');
    const drive = hm.drives.find(d => (d.DeviceID + '\\').toLowerCase() !== SYS_DRIVE.toLowerCase());
    if (!target.value && drive) target.value = drive.DeviceID + '\\DiskMate搬家';
    const onlySys = $('#mv-onlysys').checked;
    mv.apps = apps
      .filter(app => !onlySys || app.loc.toLowerCase().startsWith(SYS_DRIVE.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'))
      .map((app, index) => ({ ...app, index, size: -1 }));
    mvRenderApps();
    status.textContent = `共 ${mv.apps.length} 个应用，正在后台计算占用大小…`;
    for (const app of mv.apps) {
      app.size = app.junction ? 0 : await dirSize(app.loc, scan).catch(() => -1);
      if (scan.stop) return;
      const cell = $('#mv-table tbody').querySelector(`tr[data-idx="${app.index}"] [data-col=size]`);
      if (cell) cell.textContent = app.size < 0 ? '未知' : fmt(app.size);
    }
    status.textContent = `共 ${mv.apps.length} 个应用。点击「占用」列头按大小排序。`;
  } catch (e) {
    if (!scan.stop) status.textContent = '读取应用列表失败：' + e;
  }
}

async function mvTransfer(source, target, restore) {
  const action = restore ? '还原' : '搬家';
  stopScan(mv.scan);
  ui.busy(true, `正在${action}，复制并校验文件可能需要几分钟，请勿关闭窗口…`);
  try {
    const result = await invoke(restore ? 'restore_app' : 'move_app', { source, target });
    ui.busy(false);
    if (result.warning) await ui.alert(action + '完成，仍有残留', esc(result.warning));
    else ui.toast(`${action}完成，共 ${fmt(result.size)}`, 'success', 5000);
  } catch (e) {
    ui.busy(false);
    await ui.alert(action + '失败', esc(e).replace(/\n/g, '<br>'));
  } finally {
    mvLoadApps();
  }
}

async function mvMove() {
  const app = mv.apps[mv.sel];
  if (!app) return ui.toast('请先在列表中选中一个应用', 'warn');
  if (app.junction) return ui.toast('无法搬迁已有联接的应用', 'warn');
  const base = $('#mv-target').value.trim().replaceAll('/', '\\');
  const drive = path.parse(base).root;
  if (!drive || drive.toLowerCase() === path.parse(app.loc).root.toLowerCase())
    return ui.toast('请选择其他磁盘上的目标目录（例如 D:\\DiskMate搬家）', 'warn');
  const target = path.join(base, app.targetName);
  if (await exists(target)) return ui.toast('目标目录已存在：' + esc(target), 'error', 5000);
  const size = app.size >= 0 ? `大小约 ${fmt(app.size)}。` : '';
  if (await ui.confirm('确认搬家',
    `将 <b>${esc(app.loc)}</b><br>搬到 <b>${esc(target)}</b><br><br>${size}请确认【${esc(app.name)}】已完全退出，包括系统托盘。`,
    { okText: '开始搬家' })) await mvTransfer(app.loc, target, false);
}

async function mvRestore() {
  const rec = mv.moved[mv.selMoved];
  if (!rec) return ui.toast('请先在记录中选中一条', 'warn');
  const { source, target } = rec;
  if (!await exists(target)) {
    if (await ui.confirm('未找到目标目录',
      `请确认磁盘已连接。仅删除【${esc(rec.name)}】的搬家记录？删除后将无法一键还原。`,
      { okText: '删除记录', danger: true })) {
      try {
        await invoke('forget_move', { source, target });
        await mvLoadMoved();
      } catch (e) { ui.toast(esc(e), 'error'); }
    }
    return;
  }
  if (await ui.confirm('确认还原',
    `把【${esc(rec.name)}】从<br><b>${esc(target)}</b><br>还原回<br><b>${esc(source)}</b><br><br>请确认该软件已完全退出。`,
    { okText: '开始还原' })) await mvTransfer(source, target, true);
}

async function mvUninstall() {
  const app = mv.apps[mv.sel];
  if (!app) return ui.toast('请先选中一个应用', 'warn');
  if (!await ui.confirm('前往卸载',
    `请在 Windows 设置中找到【${esc(app.name)}】，选择「卸载」。`, { okText: '打开设置' })) return;
  try { await invoke('open_installed_apps'); }
  catch (e) { ui.toast('打开系统设置失败：' + esc(e), 'error'); }
}

$('#mv-browse').addEventListener('click', async () => {
  const p = await desktop.pickFolder('选择搬家目标目录');
  if (p) $('#mv-target').value = p;
});
$('#mv-refresh').addEventListener('click', mvLoadApps);
$('#mv-onlysys').addEventListener('change', mvLoadApps);
$('#mv-move').addEventListener('click', mvMove);
$('#mv-restore').addEventListener('click', mvRestore);
$('#mv-uninstall').addEventListener('click', mvUninstall);
$('#mv-open').addEventListener('click', () => {
  if (mv.sel < 0) return ui.toast('请先选中一个应用', 'warn');
  desktop.openPath(mv.apps[mv.sel].loc);
});
$('#mv-sort-size').addEventListener('click', () => { mv.sortBySize = !mv.sortBySize; mvRenderApps(); });
bindRowSelect($('#mv-table tbody'), i => mv.sel = i);
bindRowSelect($('#mv-moved tbody'), i => mv.selMoved = i);
