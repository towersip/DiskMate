/* DiskMate — 页面逻辑 */

/* ============================================================
 * 首页体检
 * ============================================================ */
const hm = { drives: [], checked: false };

async function hmLoadOverview() {
  const r = await systemTask('drives');
  hm.drives = parseJsonArray(r.stdout || r.out).filter(d => d.Size > 0);
  $('#hm-drives').innerHTML = hm.drives.map(d => {
    const used = d.Size - d.FreeSpace;
    const pct = used * 100 / d.Size;
    return `
    <div class="drive-row">
      <div class="dr-head">
        <span><b>${esc(d.DeviceID)}</b> <span class="dim">${esc(d.VolumeName || '本地磁盘')}</span></span>
        <span class="dim">已用 ${fmt(used)} / ${fmt(d.Size)}（剩余 ${fmt(d.FreeSpace)}）</span>
      </div>
      <div class="bar"><i class="${pct > 85 ? 'warn' : ''}" style="width:${pct.toFixed(1)}%"></i></div>
    </div>`;
  }).join('') || '<span class="dim">未读取到磁盘信息</span>';

  const osr = await systemTask('windows');
  const upH = Math.floor(system.uptime / 3600), upM = Math.floor(system.uptime % 3600 / 60);
  $('#sys-info').innerHTML =
    `系统：<b>${esc((osr.stdout || '').trim() || 'Windows')}</b><br>` +
    `处理器：<b>${esc(system.model)}</b>（${system.threads} 线程）<br>` +
    `内存：<b>${fmt(system.total)}</b>（可用 ${fmt(system.free)}）<br>` +
    `本次开机已运行：<b>${upH} 小时 ${upM} 分钟</b>`;

  // 填充磁盘下拉框（空间分析 / 大文件共用）
  const opts = hm.drives.map(d => `<option>${esc(d.DeviceID)}\\</option>`).join('') || '<option>C:\\</option>';
  $('#sp-drive').innerHTML = opts;
  $('#bf-drive').innerHTML = opts;

  hmStats();
}

function hmStats() {
  const sys = hm.drives.find(d => (d.DeviceID + '\\').toLowerCase() === SYS_DRIVE.toLowerCase()) || hm.drives[0];
  const memUsedPct = (100 * (1 - system.free / system.total)).toFixed(0);
  const cards = [
    { ico: '💽', label: '磁盘分区', num: hm.drives.length, grad: true },
    { ico: '🖴', label: `系统盘可用（${sys ? esc(sys.DeviceID) : 'C:'}）`, num: sys ? fmt(sys.FreeSpace) : '—' },
    { ico: '⚙️', label: '内存占用', num: memUsedPct + '%', grad: true },
    { ico: '🧠', label: '总内存', num: fmt(system.total) },
    { ico: '🩺', label: '健康评分', num: hm.checked ? ($('#score-val').textContent || '—') : '未体检', id: 'stat-score' },
  ];
  $('#hm-stats').innerHTML = cards.map(c => `
    <div class="stat-card">
      <div class="stat-top">
        <div class="stat-ico">${c.ico}</div>
        <div class="stat-label" title="${esc(c.label)}">${esc(c.label)}</div>
      </div>
      <div class="stat-num ${c.grad ? 'grad' : ''}">${c.num}</div>
    </div>`).join('');
}

async function hmCheck() {
  $('#hm-check').disabled = true;
  $('#score-card').classList.add('checking');
  $('#score-label').textContent = '体检中…';
  $('#score-val').textContent = '…';
  const issues = [];
  let score = 100;

  // 1) 系统盘剩余空间
  const sys = hm.drives.find(d => (d.DeviceID + '\\').toLowerCase() === SYS_DRIVE.toLowerCase());
  if (sys) {
    const freePct = sys.FreeSpace * 100 / sys.Size;
    if (freePct < 10) { score -= 25; issues.push({ ico: '🔴', t: `系统盘剩余空间仅 ${freePct.toFixed(1)}%（${fmt(sys.FreeSpace)}）`, s: '强烈建议搬家大型软件并清理垃圾', go: 'mover', btn: '去搬家' }); }
    else if (freePct < 20) { score -= 12; issues.push({ ico: '🟠', t: `系统盘剩余空间偏低（${freePct.toFixed(1)}%）`, s: '建议清理垃圾或搬走大型软件', go: 'mover', btn: '去搬家' }); }
  }

  // 2) 临时文件 / 更新缓存
  $('#score-label').textContent = '正在扫描临时文件…';
  let junk = 0;
  for (const d of [TEMP, path.join(WIN_DIR, 'Temp'), path.join(WIN_DIR, 'SoftwareDistribution', 'Download')])
    junk += await dirSize(d, { files: 0 }).catch(() => 0);
  if (junk > 2 * 1073741824) { score -= 15; issues.push({ ico: '🟠', t: `临时文件与更新缓存约 ${fmt(junk)}`, s: '可安全清理', go: 'junk', btn: '去清理' }); }
  else if (junk > 500 * 1048576) { score -= 8; issues.push({ ico: '🟡', t: `临时文件与更新缓存约 ${fmt(junk)}`, s: '可安全清理', go: 'junk', btn: '去清理' }); }

  // 3) 回收站
  $('#score-label').textContent = '正在检查回收站…';
  const rb = await systemTask('binSize');
  const rbSize = parseInt((rb.stdout || '').trim().split(/\s+/).pop()) || 0;
  if (rbSize > 1073741824) { score -= 6; issues.push({ ico: '🟡', t: `回收站占用 ${fmt(rbSize)}`, s: '确认无需恢复后可清空', go: 'junk', btn: '去清理' }); }

  // 4) 启动项数量
  $('#score-label').textContent = '正在检查启动项…';
  const st = await systemTask('startupCount');
  const stCount = parseInt((st.stdout || '').trim().split(/\s+/).pop()) || 0;
  if (stCount > 10) { score -= 8; issues.push({ ico: '🟡', t: `开机自启动项较多（${stCount} 个）`, s: '禁用不常用的启动项可加快开机', go: 'startup', btn: '去管理' }); }

  // 5) 休眠文件
  try {
    if (await exists(path.join(SYS_DRIVE, 'hiberfil.sys'))) {
      issues.push({ ico: '💡', t: '存在休眠文件 hiberfil.sys（通常为内存的 40%）', s: '不用「休眠」功能可用管理员命令 powercfg /h off 释放', go: null });
    }
  } catch { }

  score = Math.max(40, Math.round(score));
  hm.checked = true;
  $('#score-card').classList.remove('checking');
  ui.countUp($('#score-val'), score, { dur: 1100 });
  $('#score-label').textContent = score >= 90 ? '状态极佳' : score >= 75 ? '状态良好' : score >= 60 ? '建议优化' : '亟需清理';
  $('#ring-fg').style.strokeDashoffset = String(465 * (1 - score / 100));
  $('#hm-issues').innerHTML = issues.length ? issues.map((i, k) => `
    <div class="issue-row">
      <span class="issue-ico">${i.ico}</span>
      <span class="issue-txt">${esc(i.t)}<small>${esc(i.s)}</small></span>
      ${i.go ? `<button class="mini-btn" data-go="${i.go}">${i.btn}</button>` : ''}
    </div>`).join('') : '<div class="issue-row"><span class="issue-ico">✅</span><span class="issue-txt">未发现明显问题，电脑状态很好</span></div>';
  $('#hm-issues').querySelectorAll('[data-go]').forEach(b =>
    b.addEventListener('click', () => ui.go(b.dataset.go)));
  $('#hm-check').disabled = false;
  setTimeout(hmStats, 60);
}

$('#hm-check').addEventListener('click', hmCheck);
hmLoadOverview();

/* ============================================================
 * 垃圾清理
 * ============================================================ */
const jk = { cats: [], busy: false };

function jkBuildCats() {
  jk.cats = [
    ['userTemp', '用户临时文件', TEMP],
    ['systemTemp', '系统临时文件', path.join(WIN_DIR, 'Temp')],
    ['updates', 'Windows 更新缓存', '已下载的系统更新安装包'],
    ['recycle', '回收站', '清空后不可恢复，请先确认无需还原', false],
    ['icons', '缩略图 / 图标缓存', '由资源管理器自动重建'],
    ['browser', '浏览器缓存（Chrome / Edge）', '建议先关闭浏览器'],
    ['crash', '崩溃转储 / 错误报告', '程序崩溃时的调试文件'],
    ['logs', 'Windows 诊断日志', '系统安装与升级日志，排查问题时可能有用', false],
    ['graphics', 'DirectX / 显卡着色器缓存', '清理后首次启动游戏可能稍慢'],
    ['package', '开发工具缓存（npm / pip / yarn）', '下次安装依赖需重新下载', false],
  ].map(([key, name, desc, checked = true]) => ({ key, name, desc, checked, size: -1 }));
}

async function cleanCategory(key, remove) {
  return invoke('clean_category', { key, remove }).catch(error => {
    ui.toast(esc(error), 'error');
    return { size: 0, count: 0, failed: 1 };
  });
}

function jkRender() {
  $('#jk-list').innerHTML = jk.cats.map((c, i) => `
    <div class="jk-row">
      <input type="checkbox" data-idx="${i}" ${c.checked ? 'checked' : ''}>
      <div class="jk-info">
        <div class="jk-name">${esc(c.name)}</div>
        <div class="jk-desc">${esc(c.desc)}</div>
      </div>
      <div class="jk-size ${c.scanning ? 'scanning' : ''}">${c.scanning ? '<span class="spin"></span>' : (c.size < 0 ? '<span class="dim">未扫描</span>' : fmt(c.size))}</div>
    </div>`).join('');
  $('#jk-list').querySelectorAll('input').forEach(cb =>
    cb.addEventListener('change', () => jk.cats[cb.dataset.idx].checked = cb.checked));
}

async function jkScan() {
  if (jk.busy) return;
  jk.busy = true; $('#jk-scan').disabled = true; $('#jk-clean').disabled = true;
  $('#jk-status').textContent = '正在扫描…';
  let total = 0;
  for (const c of jk.cats) {
    c.scanning = true; jkRender();
    let size = 0;
    if (c.key === 'recycle') {
      const rr = await systemTask('binSize');
      size = parseInt((rr.stdout || '').trim().split(/\s+/).pop()) || 0;
    } else {
      size = (await cleanCategory(c.key, false)).size;
    }
    c.size = size; c.scanning = false; total += size;
    jkRender();
  }
  $('#jk-total').textContent = `共发现可清理垃圾 ${fmt(total)}`;
  $('#jk-status').textContent = '扫描完成，勾选后点击「一键清理」。';
  $('#jk-scan').disabled = false; $('#jk-clean').disabled = false; jk.busy = false;
}

async function jkClean() {
  if (jk.busy) return;
  const picked = jk.cats.filter(c => c.checked && c.size > 0);
  if (!picked.length) return ui.toast('没有勾选任何有内容的项目', 'warn');
  const expect = picked.reduce((s, c) => s + c.size, 0);
  if (!await ui.confirm('确认清理', `将清理 <b>${picked.length}</b> 类垃圾，预计释放 <b>${fmt(expect)}</b>。`, { okText: '开始清理', danger: true })) return;

  jk.busy = true; $('#jk-scan').disabled = true; $('#jk-clean').disabled = true;
  $('#jk-status').textContent = '正在清理…';
  const res = { freed: 0, failed: 0 };
  for (const c of picked) {
    c.scanning = true; jkRender();
    if (c.key === 'recycle') {
      const r = await systemTask('emptyBin');
      if (!r.code) { res.freed += c.size; c.size = 0; } else res.failed++;
    } else {
      const r = await cleanCategory(c.key, true);
      res.freed += r.size; res.failed += r.failed;
      c.size = Math.max(0, c.size - r.size);
    }
    c.scanning = false; jkRender();
  }
  $('#jk-total').textContent = '';
  $('#jk-status').textContent = `清理完成，共释放 ${fmt(res.freed)}` + (res.failed ? `（${res.failed} 个被占用文件已跳过）` : '');
  ui.toast(`🎉 清理完成！释放空间 <b>${fmt(res.freed)}</b>` + (res.failed ? `<br><span class="dim">${res.failed} 个文件被占用已跳过</span>` : ''), 'success', 5000);
  $('#jk-scan').disabled = false; $('#jk-clean').disabled = false; jk.busy = false;
}

jkBuildCats(); jkRender();
$('#jk-scan').addEventListener('click', jkScan);
$('#jk-clean').addEventListener('click', jkClean);

/* ============================================================
 * 启动项管理（注册表 + 启动文件夹 + 计划任务）
 * ============================================================ */
const st = { items: [], sel: -1 };

const ST_BACKUP_DIR = path.join(DM_DIR, 'DisabledStartup');

const ST_FOLDERS = {
  FolderUser: path.join(APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
  FolderCommon: path.join(PROGRAM_DATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'StartUp'),
};
const ST_SOURCE = {
  RunHKCU: '注册表(当前用户)', RunHKLM: '注册表(所有用户)', RunHKLM32: '注册表(32位)',
  FolderUser: '启动文件夹(用户)', FolderCommon: '启动文件夹(公共)', Task: '计划任务',
};

async function stLoad() {
  st.items = []; st.sel = -1;
  $('#st-status').textContent = '正在读取…';
  const rr = await systemTask('startup');
  for (const it of parseJsonArray(rr.stdout || rr.out)) {
    if (it.kind === 'BK') {
      const i = it.name.indexOf('|');
      if (i <= 0) continue;
      st.items.push({ kind: it.name.slice(0, i), name: it.name.slice(i + 1), cmd: it.cmd, enabled: false });
    } else st.items.push({ kind: it.kind, name: it.name, cmd: it.cmd, enabled: true });
  }
  for (const [kind, dir] of Object.entries(ST_FOLDERS)) {
    let names = [];
    try { names = await listNames(dir); } catch { }
    for (const n of names)
      if (/\.(lnk|exe|bat|cmd|url)$/i.test(n))
        st.items.push({ kind, name: n.replace(/\.[^.]+$/, ''), cmd: path.join(dir, n), enabled: true, file: path.join(dir, n) });
    const bdir = path.join(ST_BACKUP_DIR, kind);
    let bnames = [];
    try { bnames = await listNames(bdir); } catch { }
    for (const n of bnames)
      st.items.push({ kind, name: n.replace(/\.[^.]+$/, ''), cmd: path.join(bdir, n), enabled: false, file: path.join(bdir, n) });
  }
  // 计划任务（非微软系统任务）
  const tk = await systemTask('tasks');
  for (const t of parseJsonArray(tk.stdout || tk.out)) {
    const disabled = t.State === 1 || /disabled/i.test(String(t.State));
    st.items.push({ kind: 'Task', name: t.TaskName, cmd: (t.TaskPath || '\\') + t.TaskName, enabled: !disabled, taskPath: t.TaskPath || '\\' });
  }
  stRender();
  $('#st-count').textContent = `共 ${st.items.length} 项，${st.items.filter(i => i.enabled).length} 项已启用`;
  $('#st-status').textContent = '';
}

function stRender() {
  $('#st-table tbody').innerHTML = st.items.map((it, i) => `
    <tr data-idx="${i}">
      <td>${it.enabled ? '<span class="tag green">启用</span>' : '<span class="tag">已禁用</span>'}</td>
      <td title="${esc(it.name)}">${esc(it.name)}</td>
      <td class="dim" title="${esc(it.cmd)}">${esc(it.cmd)}</td>
      <td class="dim">${ST_SOURCE[it.kind] || esc(it.kind)}</td>
    </tr>`).join('');
  st.sel = -1;
}

async function stToggle(disable) {
  if (st.sel < 0) return ui.toast('请先选中一项', 'warn');
  const it = st.items[st.sel];
  if (it.enabled !== disable) return ui.toast(disable ? '该项已是禁用状态' : '该项已是启用状态', 'warn');
  try {
    const result = await systemTask('toggleStartup', {
      kind: it.kind, name: it.name, taskPath: it.taskPath, file: it.file && path.basename(it.file), disable,
    });
    if (result.code) throw new Error(result.stderr || result.out);
    await stLoad();
    ui.toast(disable ? `已禁用「${esc(it.name)}」，可随时恢复` : `已启用「${esc(it.name)}」`, 'success');
  } catch (e) {
    ui.toast((disable ? '禁用' : '启用') + '失败：' + esc(e.message || e), 'error', 5000);
  }
}

$('#st-refresh').addEventListener('click', stLoad);
$('#st-disable').addEventListener('click', () => stToggle(true));
$('#st-enable').addEventListener('click', () => stToggle(false));
bindRowSelect($('#st-table tbody'), i => st.sel = i);
let stLoaded = false;

/* ============================================================
 * 微信 / QQ 专清
 * ============================================================ */
const tc = { items: [], customRoots: [], busy: false, sortBySize: false };
const SAFE_WORDS = ['cache', 'temp', 'tmp', 'log', 'xlog', 'crash', 'applet', 'wmpf', 'sns', 'thumb'];
const CAUTION_WORDS = ['file', 'video', 'image', 'attach', 'recv', 'msg', 'data', 'backup', 'favorite'];

function tcClassify(name) {
  const n = name.toLowerCase();
  if (SAFE_WORDS.some(w => n === w || n === w + 's' || n.startsWith(w + '_'))) return { cat: '缓存（可安全清理）', safe: true };
  if (CAUTION_WORDS.some(w => n.includes(w))) return { cat: '聊天/数据文件（谨慎）', safe: false };
  return { cat: '其他', safe: false };
}

async function tcScan() {
  if (tc.busy) return;
  tc.items = [];
  tc.busy = true;
  try {
    const entries = await invoke('chat_folders', { custom: tc.customRoots });
    tc.items = entries.map(({ app, path: folder }) => ({
      app, path: folder, ...tcClassify(path.basename(folder)), size: -1, checked: false,
    }));
  } finally { tc.busy = false; }
  if (!tc.items.length) {
    $('#tc-status').textContent = '未找到微信/QQ 数据目录。若修改过保存位置，请用「添加目录」指定。';
    tcRender(); return;
  }
  tc.busy = true; $('#tc-scan').disabled = true; $('#tc-clean').disabled = true;
  $('#tc-status').textContent = '正在计算各目录大小…';
  tcRender();
  let total = 0;
  for (const it of tc.items) {
    it.size = await dirSize(it.path, { files: 0 }).catch(() => 0);
    total += it.size;
    tcUpdateRow(it);
  }
  $('#tc-total').textContent = `合计 ${fmt(total)}`;
  $('#tc-status').textContent = '扫描完成。「勾选全部缓存」可快速选择安全项。';
  $('#tc-scan').disabled = false; $('#tc-clean').disabled = false; tc.busy = false;
}

function tcRender() {
  const arr = tc.sortBySize ? [...tc.items].sort((a, b) => (b.size ?? -1) - (a.size ?? -1)) : tc.items;
  $('#tc-table tbody').innerHTML = arr.map(it => {
    const i = tc.items.indexOf(it);
    const tag = it.safe ? 'green' : (it.cat.startsWith('聊天') ? 'orange' : '');
    return `
    <tr data-idx="${i}">
      <td><input type="checkbox" data-idx="${i}" ${it.checked ? 'checked' : ''}></td>
      <td>${esc(it.app)}</td>
      <td><span class="tag ${tag}">${esc(it.cat)}</span></td>
      <td class="num" data-col="size">${fmt(it.size)}</td>
      <td class="dim" title="${esc(it.path)}">${esc(it.path)}</td>
    </tr>`;
  }).join('');
  $('#tc-table tbody').querySelectorAll('input').forEach(cb =>
    cb.addEventListener('change', () => tc.items[cb.dataset.idx].checked = cb.checked));
}
function tcUpdateRow(it) {
  const i = tc.items.indexOf(it);
  const tr = $('#tc-table tbody').querySelector(`tr[data-idx="${i}"]`);
  if (tr) tr.querySelector('[data-col=size]').textContent = fmt(it.size);
}

async function tcClean() {
  if (tc.busy) return;
  const picked = tc.items.filter(i => i.checked && i.size > 0);
  if (!picked.length) return ui.toast('请先勾选要清理的目录', 'warn');
  const expect = picked.reduce((s, i) => s + i.size, 0);
  const caution = picked.filter(i => !i.safe).length;
  const warn = caution
    ? `<br><br>⚠ 其中 <b>${caution}</b> 项属于「聊天/数据文件」，包含聊天中的原始文件，<b>删除后无法从本机找回</b>！`
    : '';
  if (!await ui.confirm('确认清理', `将清理 <b>${picked.length}</b> 个目录，预计释放 <b>${fmt(expect)}</b>。${warn}`, { okText: '开始清理', danger: caution > 0 })) return;

  tc.busy = true; $('#tc-scan').disabled = true; $('#tc-clean').disabled = true;
  $('#tc-status').textContent = '正在清理…';
  const res = { freed: 0, failed: 0 };
  for (const it of picked) {
    const result = await invoke('clean_chat', { dir: it.path }).catch(() => ({ size: 0, failed: 1 }));
    res.freed += result.size; res.failed += result.failed;
    it.size = Math.max(0, it.size - result.size); it.checked = false;
  }
  tcRender();
  $('#tc-status').textContent = `清理完成，共释放 ${fmt(res.freed)}` + (res.failed ? `（${res.failed} 个被占用文件已跳过，退出微信/QQ 后可再清）` : '');
  ui.toast(`🎉 清理完成！释放空间 <b>${fmt(res.freed)}</b>`, 'success', 5000);
  $('#tc-scan').disabled = false; $('#tc-clean').disabled = false; tc.busy = false;
}

$('#tc-scan').addEventListener('click', tcScan);
$('#tc-add').addEventListener('click', async () => {
  const p = await desktop.pickFolder('选择要扫描的目录（如自定义的微信文件保存位置）');
  if (p && !tc.customRoots.includes(p)) {
    tc.customRoots.push(p);
    ui.toast('已添加：' + esc(p) + '，点击「扫描」生效', 'info');
  }
});
$('#tc-safe').addEventListener('click', () => {
  for (const i of tc.items) if (i.safe && i.size > 0) i.checked = true;
  tcRender();
});
$('#tc-clean').addEventListener('click', tcClean);
$('#tc-sort-size').addEventListener('click', () => { tc.sortBySize = !tc.sortBySize; tcRender(); });

/* ============================================================
 * 设置 & 懒加载
 * ============================================================ */
$('#set-moves-path').textContent = MOVES_FILE;
$('#set-open-data').addEventListener('click', () => {

  desktop.openPath(DM_DIR);
});

window.addEventListener('page-show', e => {
  const p = e.detail;
  if (p === 'mover' && !mvLoaded) { mvLoaded = true; mvLoadApps(); }
  if (p === 'startup' && !stLoaded) { stLoaded = true; stLoad(); }
  if (p === 'space' && sp.view === 'map' && sp.root) spRenderMap();
});

/* ============================================================
 * v2.1 —— 首页实时状态（CPU / 内存）
 * ============================================================ */
setInterval(async () => {
  if (!$('#page-home').classList.contains('active')) return;
  const live = await invoke('usage');
  const total = live.ticks - system.ticks;
  const c = total > 0 ? Math.max(0, 100 * (1 - (live.idle - system.idle) / total)) : 0;
  Object.assign(system, live);
  const m = 100 * (1 - system.free / system.total);
  $('#live-cpu-txt').textContent = c.toFixed(0) + '%';
  $('#live-mem-txt').textContent = `${m.toFixed(0)}%（${fmt(system.total - system.free)} / ${fmt(system.total)}）`;
  const cb = $('#live-cpu-bar'), mb = $('#live-mem-bar');
  cb.style.width = c.toFixed(0) + '%'; cb.className = c > 85 ? 'warn' : '';
  mb.style.width = m.toFixed(0) + '%'; mb.className = m > 85 ? 'warn' : '';
}, 2000);

/* ============================================================
 * v2.1 —— 系统加速（进程 / 内存释放）
 * ============================================================ */
const bo = { procs: [], sel: -1, busy: false };

async function boLoad() {
  $('#bo-status').textContent = '正在读取进程…';
  const r = await systemTask('processes');
  bo.procs = parseJsonArray(r.stdout || r.out);
  $('#bo-table tbody').innerHTML = bo.procs.map((p, i) => `
    <tr data-idx="${i}">
      <td title="${esc(p.Name)}">${esc(p.Name)}</td>
      <td class="dim">${p.Id}</td>
      <td class="num">${fmt(p.WS)}</td>
      <td class="dim" title="${esc(p.MainWindowTitle || '')}">${esc(p.MainWindowTitle || '')}</td>
    </tr>`).join('');
  bo.sel = -1;
  const totalWs = bo.procs.reduce((s, p) => s + (p.WS || 0), 0);
  $('#bo-status').textContent = `显示内存占用前 ${bo.procs.length} 的进程（合计 ${fmt(totalWs)}）。`;
  Object.assign(system, await invoke('usage'));
  $('#bo-total').textContent = `内存使用 ${(100 * (1 - system.free / system.total)).toFixed(0)}%`;
}

async function boTrim() {
  if (bo.busy) return;
  bo.busy = true; $('#bo-trim').disabled = true;
  ui.busy(true, '正在释放各进程闲置内存…');
  const r = await systemTask('trimMemory');
  ui.busy(false);
  const m = (r.stdout || '').trim().match(/(\d+)\s+(\d+)\s+(\d+)\s*$/);
  if (m) {
    const freed = Math.max(0, (+m[3] - +m[2]) * 1024);
    ui.toast(`⚡ 已优化 ${m[1]} 个进程${freed > 0 ? `，释放内存约 <b>${fmt(freed)}</b>` : ''}`, 'success', 4500);
  } else {
    ui.toast('未能读取内存释放结果', 'warn');
  }
  bo.busy = false; $('#bo-trim').disabled = false;
  boLoad();
}

async function boKill() {
  if (bo.sel < 0) return ui.toast('请先选中一个进程', 'warn');
  const p = bo.procs[bo.sel];
  const protectedNames = ['system', 'idle', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'smss', 'dwm', 'explorer', 'diskmate'];
  if (protectedNames.includes(String(p.Name).toLowerCase()))
    return ui.toast('该进程是系统关键进程或本程序自身，不允许结束', 'error');
  if (!await ui.confirm('结束进程', `确定强制结束【${esc(p.Name)}】(PID ${p.Id})？<br><span class="dim">未保存的数据可能丢失。</span>`, { okText: '结束进程', danger: true })) return;
  const r = await systemTask('stopProcess', { id: p.Id, name: p.Name });
  if (/OK/.test(r.stdout || '')) { ui.toast(`已结束 ${esc(p.Name)}`, 'success'); boLoad(); }
  else ui.toast('结束失败：' + esc((r.stderr || r.out).trim().slice(0, 150)), 'error', 5000);
}

$('#bo-refresh').addEventListener('click', boLoad);
$('#bo-trim').addEventListener('click', boTrim);
$('#bo-kill').addEventListener('click', boKill);
bindRowSelect($('#bo-table tbody'), i => bo.sel = i);
let boLoaded = false;

/* ============================================================
 * v2.1 —— 隐私清理
 * ============================================================ */
const pv = { items: [], busy: false };

function pvBuild() {

  pv.items = [
    { name: '最近打开的文档记录', desc: '开始菜单/资源管理器里的「最近使用」列表（不影响文件本身）',
      key: 'recent', checked: true, size: -1 },
    { name: '「运行」对话框历史', desc: 'Win+R 运行框的历史命令记录', reg: 'RunMRU', checked: true, size: -1 },
    { name: '资源管理器地址栏历史', desc: '文件夹地址栏输入过的路径记录', reg: 'TypedPaths', checked: true, size: -1 },
    { name: '剪贴板内容', desc: '清空当前剪贴板（防止密码等敏感内容残留）', clip: true, checked: true, size: -1 },
    { name: 'Chrome 浏览历史', desc: '删除历史记录数据库（书签/密码不受影响，需先关闭 Chrome）',
      key: 'chrome', checked: false, size: -1 },
    { name: 'Edge 浏览历史', desc: '删除历史记录数据库（书签/密码不受影响，需先关闭 Edge）',
      key: 'edge', checked: false, size: -1 },
  ];
}

async function pvScan() {
  if (pv.busy) return;
  pv.busy = true; $('#pv-scan').disabled = true; $('#pv-clean').disabled = true;
  pvBuild();
  let total = 0;
  for (const it of pv.items) {
    let size = 0, count = 0;
    if (it.reg) {
      const r = await systemTask('history', { key: it.reg });
      count = parseInt((r.stdout || '').trim().split(/\s+/).pop()) || 0;
      it.count = count; size = 0;
    } else if (it.clip) {
      it.count = -1;
    } else {
      const result = await cleanCategory(it.key, false);
      size = result.size; it.count = result.count;
    }
    it.size = size; total += size;
  }
  pvRender();
  $('#pv-total').textContent = `共 ${pv.items.reduce((s, i) => s + Math.max(0, i.count || 0), 0)} 条痕迹`;
  $('#pv-status').textContent = '扫描完成，勾选后点击「一键清除」。';
  $('#pv-scan').disabled = false; $('#pv-clean').disabled = false; pv.busy = false;
}

function pvRender() {
  $('#pv-list').innerHTML = pv.items.map((it, i) => `
    <div class="jk-row">
      <input type="checkbox" data-idx="${i}" ${it.checked ? 'checked' : ''}>
      <div class="jk-info">
        <div class="jk-name">${esc(it.name)}</div>
        <div class="jk-desc">${esc(it.desc)}</div>
      </div>
      <div class="jk-size">${it.size < 0 ? '<span class="dim">未扫描</span>' :
        (it.clip ? '<span class="dim">—</span>' :
         `${it.count} 条${it.size > 0 ? ' · ' + fmt(it.size) : ''}`)}</div>
    </div>`).join('');
  $('#pv-list').querySelectorAll('input').forEach(cb =>
    cb.addEventListener('change', () => pv.items[cb.dataset.idx].checked = cb.checked));
}

async function pvClean() {
  if (pv.busy) return;
  const picked = pv.items.filter(i => i.checked && (i.clip || (i.count || 0) > 0));
  if (!picked.length) return ui.toast('没有勾选任何有内容的项目', 'warn');
  if (!await ui.confirm('清除痕迹', `将清除 <b>${picked.length}</b> 类使用痕迹。浏览历史清除后不可恢复。`, { okText: '清除', danger: true })) return;
  pv.busy = true; $('#pv-clean').disabled = true;
  let cleaned = 0, failed = 0;
  for (const it of picked) {
    if (it.reg || it.clip) {
      const r = await systemTask(it.clip ? 'clipboard' : 'history', { key: it.reg, remove: true });
      if (r.code) failed++; else cleaned += it.clip ? 1 : it.count;
    } else {
      const result = await cleanCategory(it.key, true);
      cleaned += result.count; failed += result.failed;
    }
    it.size = -1; it.count = 0;
  }
  pv.busy = false;
  ui.toast(`已清除 ${cleaned} 条痕迹` + (failed ? `（${failed} 条被占用，关闭浏览器后重试）` : ''), failed ? 'warn' : 'success', 4500);
  pvScan();
}

$('#pv-scan').addEventListener('click', pvScan);
$('#pv-clean').addEventListener('click', pvClean);
pvBuild(); pvRender();

/* ============================================================
 * v2.1 —— 软件更新（winget）
 * ============================================================ */
const up = { rows: [], busy: false };

async function upScan() {
  if (up.busy) return;
  up.busy = true; $('#up-scan').disabled = true;
  $('#up-status').textContent = '正在通过 winget 检查更新（首次可能较慢）…';
  $('#up-table tbody').innerHTML = '';
  const r = await systemTask('wingetList');
  up.busy = false; $('#up-scan').disabled = false;
  if (/'winget'|不是内部或外部命令|not recognized/i.test(r.out) || (r.code !== 0 && !r.out.trim())) {
    $('#up-status').textContent = '未找到 winget（Windows 应用安装程序）。可在 Microsoft Store 安装「应用安装程序」后重试。';
    return;
  }
  // 去掉进度条回车残留（\r 之后为最终内容）
  const lines = r.out.split(/\r?\n/).map(l => l.includes('\r') ? l.split('\r').pop() : l);
  const headIdx = lines.findIndex(l => /^(名称|Name)\s+(ID)\s+/.test(l));
  if (headIdx < 0) {
    $('#up-status').textContent = /No installed package|没有可用的升级|无可用升级|as no available upgrade/i.test(r.out)
      ? '所有软件均为最新版本 🎉' : '未能解析 winget 输出。';
    return;
  }
  // 按表头各列的字符起始位置切固定宽度列（比按空白 split 更稳）
  const head = lines[headIdx];
  const colAt = re => { const m = head.match(re); return m ? m.index : -1; };
  const cId = colAt(/\bID\b/), cVer = colAt(/(版本|Version)/),
        cAvail = colAt(/(可用|Available)/), cSrc = colAt(/(源|Source)/);
  const rows = [];
  const slice = (l, a, b) => (a < 0 ? '' : (b < 0 ? l.slice(a) : l.slice(a, b))).trim();
  for (let i = headIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || /^-{3,}$/.test(l.trim()) || /^\d+\s+(升级|upgrades?|package)/i.test(l.trim())) continue;
    if (l.length < cAvail) continue;
    const name = slice(l, 0, cId), id = slice(l, cId, cVer),
          cur = slice(l, cVer, cAvail), next = slice(l, cAvail, cSrc),
          src = slice(l, cSrc, -1);
    if (!id || !next) continue;
    if (cSrc >= 0 && src && !/winget|msstore/i.test(src)) continue;
    rows.push({ name: name || id, id, cur, next });
  }
  up.rows = rows;
  $('#up-table tbody').innerHTML = rows.map((x, i) => `
    <tr data-idx="${i}">
      <td title="${esc(x.name)}">${esc(x.name)}</td>
      <td class="dim">${esc(x.cur)}</td>
      <td><span class="tag green">${esc(x.next)}</span></td>
      <td class="dim" title="${esc(x.id)}">${esc(x.id)}</td>
      <td><button class="mini-btn" data-up="${i}">升级</button></td>
    </tr>`).join('');
  $('#up-total').textContent = rows.length ? `${rows.length} 个可更新` : '';
  $('#up-status').textContent = rows.length ? '点击「升级」自动下载安装最新版。' : '所有软件均为最新版本 🎉';
  $('#up-table tbody').querySelectorAll('[data-up]').forEach(b =>
    b.addEventListener('click', () => upDo(+b.dataset.up, b)));
}

async function upDo(i, btn) {
  const x = up.rows[i];
  btn.disabled = true; btn.textContent = '升级中…';
  ui.toast(`开始升级 ${esc(x.name)}，请稍候…`, 'info');
  const r = await systemTask('wingetUpgrade', { id: x.id });
  if (r.code === 0) { ui.toast(`✅ ${esc(x.name)} 升级完成`, 'success'); btn.textContent = '已完成'; }
  else { ui.toast(`${esc(x.name)} 升级失败（可能需要手动安装）`, 'error', 5000); btn.disabled = false; btn.textContent = '升级'; }
}

$('#up-scan').addEventListener('click', upScan);

/* ============================================================
 * v2.1 —— 工具箱
 * ============================================================ */
const TOOLS = [
  { ico: '🛠️', name: '系统文件修复', desc: '运行 SFC /scannow 检查并修复受损系统文件（弹出窗口显示进度）',
    run: () => systemTask('sfc') },
  { ico: '🧊', name: 'WinSxS 组件瘦身', desc: '清理系统组件存储中的过期更新（可回收数 GB，弹窗显示进度）',
    run: () => systemTask('dism') },
  { ico: '🌐', name: '刷新 DNS 缓存', desc: '解决部分网页打不开/解析异常的问题',
    run: async () => { const r = await systemTask('flushDns'); ui.toast(r.code === 0 ? 'DNS 缓存已刷新' : '操作失败', r.code === 0 ? 'success' : 'error'); } },
  { ico: '📡', name: '重置网络', desc: '重置 Winsock（网络异常时使用，完成后需重启电脑）', confirm: '将执行 netsh winsock reset，完成后需要重启电脑生效。',
    run: async () => { const r = await systemTask('winsock'); ui.toast(r.code === 0 ? '网络已重置，请重启电脑生效' : '操作失败', r.code === 0 ? 'success' : 'error', 5000); } },
  { ico: '🖼️', name: '重建图标缓存', desc: '修复桌面/资源管理器图标显示异常（会重启资源管理器）', confirm: '将重启资源管理器（桌面会闪一下），并重建图标缓存。',
    run: async () => {
      const r = await systemTask('rebuildIcons');
      if (r.code) return ui.toast('重建失败', 'error');
      ui.toast('图标缓存已重建', 'success');
    } },
  { ico: '🔥', name: '文件粉碎', desc: '覆写后删除文件；机械硬盘效果较可靠，SSD/云盘受存储机制限制无法保证彻底不可恢复',
    run: async () => {
      const { files, total } = await invoke('pick_shred_files');
      if (!files.length) return;

      if (!await ui.confirm('文件粉碎', `将覆写并删除 ${files.length} 个文件（${fmt(total)}）：<br>${files.slice(0, 5).map(esc).join('<br>')}${files.length > 5 ? '<br>…' : ''}<br><br><b style="color:#EF4444">操作不可撤销。SSD、云盘和写时复制文件系统可能仍保留底层副本，无法承诺绝对不可恢复。</b>`, { okText: '确认粉碎', danger: true })) return;
      let ok = 0, fail = 0;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        ui.busy(true, `正在粉碎 ${i + 1}/${files.length}：${path.basename(f)}`);
        try { await invoke('shred', { path: f }); ok++; } catch { fail++; }
      }
      ui.busy(false);
      ui.toast(`已粉碎 ${ok} 个文件` + (fail ? `（${fail} 个失败，可能被占用）` : ''), fail ? 'warn' : 'success', 5000);
    } },
  { ico: '⏱️', name: '创建系统还原点', desc: '为当前系统状态创建还原点，出问题时可回退',
    run: async () => {
      if (!await ui.confirm('创建系统还原点', '将为当前系统创建一个还原点（需要系统保护已开启，可能耗时 1-2 分钟）。')) return;
      ui.busy(true, '正在创建还原点…');
      const r = await systemTask('restorePoint');
      ui.busy(false);
      ui.toast(/OK/.test(r.stdout || '') ? '✅ 系统还原点已创建' : '创建失败：' + esc((r.stderr || r.out).trim().slice(0, 150)), /OK/.test(r.stdout || '') ? 'success' : 'error', 5000);
    } },
  { ico: '🔙', name: '打开系统还原', desc: '打开 Windows 系统还原向导（回退到还原点）', run: () => systemTask('restore') },
  { ico: '📝', name: 'Hosts 编辑器', desc: '用记事本以管理员权限编辑 hosts 文件（域名映射）',
    run: () => systemTask('hosts') },
  { ico: '🔋', name: '电池健康报告', desc: '生成笔记本电池损耗报告（HTML，自动打开）',
    run: async () => {
      ui.busy(true, '正在生成电池报告…');
      const out = path.join(DM_DIR, 'battery-report.html');
      const r = await systemTask('battery');
      ui.busy(false);
      if (!r.code && await exists(out)) { desktop.openPath(out); ui.toast('电池报告已生成', 'success'); }
      else ui.toast('生成失败（台式机可能无电池）', 'warn', 4000);
    } },
  { ico: '🧩', name: '磁盘优化/碎片整理', desc: '打开 Windows 磁盘优化工具（SSD 执行 TRIM）', run: () => systemTask('dfrgui') },
  { ico: '🧮', name: '磁盘清理(系统)', desc: '打开 Windows 自带磁盘清理工具', run: () => systemTask('cleanmgr') },
  { ico: '📋', name: '任务管理器', desc: '查看进程 / 性能 / 启动详情', run: () => systemTask('taskmgr') },
  { ico: '🔧', name: '设备管理器', desc: '查看和管理硬件设备驱动', run: () => systemTask('devmgmt') },
  { ico: '⚙️', name: '系统配置', desc: '打开 msconfig（引导 / 服务管理）', run: () => systemTask('msconfig') },
  { ico: '🗄️', name: '服务管理', desc: '打开 services.msc 管理系统服务', run: () => systemTask('services') },
  { ico: '📊', name: '磁盘管理', desc: '分区 / 格式化 / 更改盘符', run: () => systemTask('diskmgmt') },
];

$('#tool-grid').innerHTML = TOOLS.map((t, i) => `
  <div class="tool-card" data-idx="${i}" role="button" tabindex="0" aria-label="${esc(t.name)}：${esc(t.desc)}">
    <div class="t-ico">${t.ico}</div>
    <div class="t-name">${esc(t.name)}</div>
    <div class="t-desc">${esc(t.desc)}</div>
  </div>`).join('');
$('#tool-grid').querySelectorAll('.tool-card').forEach(card =>
  ui.bindActivation(card, async () => {
    const t = TOOLS[card.dataset.idx];
    if (t.confirm && !await ui.confirm(t.name, t.confirm, { okText: '执行', danger: true })) return;
    try {
      const result = await t.run();
      if (result?.code) throw new Error(result.stderr || result.out);
    }
    catch (e) { ui.busy(false); ui.toast(`${esc(t.name)}执行失败：${esc(e.message || e)}`, 'error', 5000); }
  }));

/* v2.1 懒加载 */
window.addEventListener('page-show', e => {
  if (e.detail === 'boost' && !boLoaded) { boLoaded = true; boLoad(); }
});

/* ============================================================
 * v2.2 —— 驱动管理
 * ============================================================ */
const dv = { list: [], busy: false };

async function dvScan() {
  if (dv.busy) return;
  dv.busy = true; $('#dv-scan').disabled = true;
  $('#dv-status').textContent = '正在读取驱动列表…';
  // 已签名驱动 + 有问题的 PnP 设备（ConfigManagerErrorCode != 0）
  const r = await systemTask('drivers');
  dv.busy = false; $('#dv-scan').disabled = false;
  if (r.code) { $('#dv-status').textContent = '无法读取驱动信息，请检查系统权限。'; return; }
  const rows = parseJsonArray(r.stdout || r.out);
  dv.list = rows.map(x => ({
    name: x.DeviceName || '', ver: x.DriverVersion || '', mfr: x.Manufacturer || '',
    cls: x.DeviceClass || '', err: x.Err || 0,
    date: (String(x.DriverDate || '').match(/^\d{8}|\/Date\((\d+)\)/) ? dvFmtDate(x.DriverDate) : ''),
  }));
  dvRender();
  const bad = dv.list.filter(d => d.err).length;
  $('#dv-total').textContent = `共 ${dv.list.length} 个驱动` + (bad ? ` · ${bad} 个异常` : '');
  $('#dv-status').textContent = bad ? `发现 ${bad} 个异常设备（黄色叹号），建议更新或重装其驱动。` : '所有设备驱动工作正常。';
}

function dvFmtDate(v) {
  const s = String(v);
  let m = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/\/Date\((\d+)\)/);
  if (m) { const d = new Date(+m[1]); return isFinite(d) ? d.toISOString().slice(0, 10) : ''; }
  return '';
}

function dvRender() {
  const kw = $('#dv-filter').value.trim().toLowerCase();
  const onlyBad = $('#dv-onlybad').checked;
  const arr = dv.list.filter(d =>
    (!onlyBad || d.err) &&
    (!kw || d.name.toLowerCase().includes(kw) || d.mfr.toLowerCase().includes(kw)));
  $('#dv-table tbody').innerHTML = arr.map(d => `
    <tr>
      <td>${d.err ? '<span class="tag red">异常</span>' : '<span class="tag green">正常</span>'}</td>
      <td title="${esc(d.name)}">${esc(d.name)}</td>
      <td class="dim" title="${esc(d.mfr)}">${esc(d.mfr)}</td>
      <td class="dim">${esc(d.ver)}</td>
      <td class="dim">${esc(d.date)}</td>
      <td class="dim">${esc(d.cls)}</td>
    </tr>`).join('') || '<tr><td colspan="6" style="text-align:center;padding:24px" class="dim">无匹配结果</td></tr>';
}

async function dvBackup() {
  const dir = await desktop.pickFolder('选择驱动备份目录（建议空文件夹）');
  if (!dir) return;
  const target = path.join(dir, 'DriverBackup_' + new Date().toISOString().slice(0, 10).replace(/-/g, ''));
  if (!await ui.confirm('备份全部驱动', `将把本机所有第三方驱动导出到：<br><b>${esc(target)}</b><br><br>该过程可能需要几分钟。`, { okText: '开始备份' })) return;
  ui.busy(true, '正在导出驱动（可能需要几分钟）…');
  const r = await systemTask('driverBackup', { target });
  ui.busy(false);
  let count = 0;
  try { count = (await listNames(target)).length; } catch { }
  if (r.code === 0 && count > 0) {
    ui.toast(`✅ 驱动已备份到 ${count} 个文件夹`, 'success', 5000);
    desktop.openPath(target);
  } else {
    ui.toast('备份未生成文件，请确认以管理员身份运行', 'error', 5000);
  }
}

$('#dv-scan').addEventListener('click', dvScan);
$('#dv-filter').addEventListener('input', () => dv.list.length && dvRender());
$('#dv-onlybad').addEventListener('change', () => dv.list.length && dvRender());
$('#dv-backup').addEventListener('click', dvBackup);
let dvLoaded = false;

/* ============================================================
 * v2.2 —— 硬件信息
 * ============================================================ */
const hw = { text: '' };

async function hwScan() {
  $('#hw-status').textContent = '正在读取硬件信息…';
  $('#hw-grid').innerHTML = '<span class="dim">读取中…</span>';
  const r = await systemTask('hardware');
  const d = parseJsonArray('[' + (r.stdout || r.out).trim() + ']')[0] || {};
  const cards = [];
  const arr = x => Array.isArray(x) ? x : (x ? [x] : []);

  cards.push(hwCard('🧠', '处理器', arr(d.cpu).map(c =>
    [[c.name, ''], ['核心 / 线程', `${c.cores} 核 ${c.threads} 线程`], ['主频', c.mhz ? (c.mhz / 1000).toFixed(2) + ' GHz' : '-']]).flat()));

  cards.push(hwCard('🎮', '显卡', arr(d.gpu).map(g =>
    [[g.name, ''], ['显存', g.ram > 0 ? fmt(g.ram) : '共享/未知'], ['驱动版本', g.drv || '-']]).flat()));

  const memRows = arr(d.mem).map(m => [`${m.slot || '内存'}`, `${fmt(m.cap)} ${m.speed ? m.speed + 'MHz' : ''} ${(m.mfr || '').trim()}`.trim()]);
  const memTotal = arr(d.mem).reduce((s, m) => s + (m.cap || 0), 0);
  cards.push(hwCard('💾', `内存（共 ${fmt(memTotal)}）`, memRows.length ? memRows : [['—', '未读取到']]));

  cards.push(hwCard('🗄️', '硬盘', arr(d.disk).map(k =>
    [k.model || '磁盘', `${fmt(k.size)} ${/ssd/i.test(k.type || '') ? 'SSD' : (k.type || '')}`.trim()])));

  if (d.sys) {
    const s = d.sys;
    cards.push(hwCard('🖥️', '主机 / 系统', [
      ['厂商型号', `${(s.maker || '').trim()} ${(s.model || '').trim()}`.trim() || '-'],
      ['主板', (s.board || '').trim() || '-'],
      ['BIOS', (s.bios || '').trim() || '-'],
      ['操作系统', s.os || '-'],
      ['系统版本', s.osver || '-'],
      ['计算机名', s.host || '-'],
    ]));
  }
  const mons = arr(d.mon);
  if (mons.length) cards.push(hwCard('📺', '显示器', mons.map((m, i) => [`显示器 ${i + 1}`, `${m.w} × ${m.h}`])));

  $('#hw-grid').innerHTML = cards.join('');
  // 生成纯文本清单
  hw.text = cards2text(d, arr, memTotal);
  $('#hw-status').textContent = '读取完成。';
}

function hwCard(ico, title, kvs) {
  const rows = kvs.filter(kv => kv[0]).map(kv =>
    kv[1] === '' ? `<div class="hw-kv"><span class="v" style="text-align:left;font-weight:600">${esc(kv[0])}</span></div>`
                 : `<div class="hw-kv"><span class="k">${esc(kv[0])}</span><span class="v">${esc(kv[1])}</span></div>`).join('');
  return `<div class="hw-card"><div class="hw-head"><span class="hw-ico">${ico}</span>${esc(title)}</div>${rows}</div>`;
}

function cards2text(d, arr, memTotal) {
  const L = [];
  L.push('===== 本机硬件配置清单 =====');
  L.push('生成时间：' + new Date().toLocaleString('zh-CN'));
  L.push('');
  arr(d.cpu).forEach(c => L.push(`处理器：${c.name}（${c.cores}核${c.threads}线程 @ ${(c.mhz / 1000).toFixed(2)}GHz）`));
  arr(d.gpu).forEach(g => L.push(`显卡：${g.name}${g.ram > 0 ? '（' + fmt(g.ram) + '）' : ''}`));
  L.push(`内存：共 ${fmt(memTotal)}`);
  arr(d.mem).forEach(m => L.push(`  - ${m.slot}: ${fmt(m.cap)} ${m.speed ? m.speed + 'MHz' : ''} ${(m.mfr || '').trim()}`));
  arr(d.disk).forEach(k => L.push(`硬盘：${k.model}（${fmt(k.size)}）`));
  if (d.sys) { L.push(`主板：${(d.sys.board || '').trim()}`); L.push(`系统：${d.sys.os}（${d.sys.osver}）`); }
  return L.join('\n');
}

$('#hw-scan').addEventListener('click', hwScan);
$('#hw-copy').addEventListener('click', async () => {
  if (!hw.text) return ui.toast('请先刷新读取硬件信息', 'warn');
  await navigator.clipboard.writeText(hw.text);
  ui.toast('配置清单已复制到剪贴板', 'success');
});
$('#hw-export').addEventListener('click', async () => {
  if (!hw.text) return ui.toast('请先刷新读取硬件信息', 'warn');
  const dir = await desktop.pickFolder('选择保存位置');
  if (!dir) return;
  const fp = path.join(dir, '硬件配置清单.txt');
  try { await invoke('save_report', { dir, text: hw.text }); ui.toast('已保存：' + esc(fp), 'success', 4000); desktop.showInFolder(fp); }
  catch (e) { ui.toast('保存失败：' + esc(e.message || e), 'error'); }
});

/* v2.2 懒加载 */
window.addEventListener('page-show', e => {
  if (e.detail === 'driver' && !dvLoaded) { dvLoaded = true; dvScan(); }
  if (e.detail === 'hardware' && !hw.text) hwScan();
});

/* ============================================================
 * v2.3 —— 磁盘健康 (SMART)
 * ============================================================ */
async function dhScan() {
  $('#dh-scan').disabled = true;
  $('#dh-status').textContent = '正在读取硬盘健康数据…';
  $('#dh-grid').innerHTML = '<span class="dim">读取中…</span>';
  const r = await systemTask('diskHealth');
  $('#dh-scan').disabled = false;
  const rows = parseJsonArray(r.stdout || r.out);
  if (!rows.length) {
    $('#dh-grid').innerHTML = '<span class="dim">未读取到硬盘信息（可能需要管理员权限，或系统不支持）。</span>';
    $('#dh-status').textContent = '';
    return;
  }
  const mediaName = m => ({ 3: 'HDD 机械硬盘', 4: 'SSD 固态硬盘' }[m] || (String(m).match(/ssd/i) ? 'SSD' : (String(m).match(/hdd/i) ? 'HDD' : (m || '未知'))));
  const busName = b => ({ 7: 'USB', 8: 'RAID', 11: 'SATA', 17: 'NVMe' }[b] || b || '');
  const healthMap = h => {
    const s = String(h);
    if (s === '0' || /^healthy$/i.test(s)) return ['green', '健康'];
    if (s === '1' || /warning/i.test(s)) return ['orange', '警告'];
    return ['red', '异常'];
  };
  $('#dh-grid').innerHTML = rows.map(d => {
    const [cls, txt] = healthMap(d.health);
    const kvs = [
      ['接口 / 类型', `${busName(d.bus)} · ${mediaName(d.media)}`],
      ['容量', fmt(d.size)],
      ['健康状态', `<span class="tag ${cls}">${txt}</span>`],
    ];
    if (d.temp > 0) kvs.push(['温度', d.temp + ' °C']);
    if (d.poh > 0) kvs.push(['通电时长', `${d.poh} 小时（约 ${(d.poh / 24 / 365).toFixed(1)} 年）`]);
    if (d.wear > 0) kvs.push(['SSD 损耗', `${d.wear}%（剩余寿命约 ${100 - d.wear}%）`]);
    if (d.readErr > 0 || d.writeErr > 0) kvs.push(['读写错误', `读 ${d.readErr} / 写 ${d.writeErr}`]);
    const rows2 = kvs.map(kv => `<div class="hw-kv"><span class="k">${esc(kv[0])}</span><span class="v">${kv[1]}</span></div>`).join('');
    return `<div class="hw-card"><div class="hw-head"><span class="hw-ico">🗄️</span>${esc(d.name || '硬盘')}</div>${rows2}</div>`;
  }).join('');
  const bad = rows.filter(d => healthMap(d.health)[0] !== 'green').length;
  $('#dh-status').textContent = bad ? `⚠ 有 ${bad} 块硬盘状态异常，建议尽快备份数据。` : '所有硬盘健康状态良好。';
}
$('#dh-scan').addEventListener('click', dhScan);

/* ============================================================
 * v2.3 —— 网络工具
 * ============================================================ */
const nw = { timer: null, last: null };

async function nwInfo() {
  $('#nw-info').innerHTML = '读取中…';
  const r = await systemTask('network');
  const d = parseJsonArray('[' + (r.stdout || r.out).trim() + ']')[0] || {};
  $('#nw-info').innerHTML = [
    ['网卡', d.adapter], ['内网 IP', d.ipv4], ['网关', d.gw],
    ['DNS', d.dns], ['公网 IP', d.pub],
  ].filter(kv => kv[1]).map(kv => `<div class="hw-kv"><span class="k">${esc(kv[0])}</span><span class="v">${esc(kv[1])}</span></div>`).join('');
}

function nwStartSpeed() {
  if (nw.timer) clearInterval(nw.timer);
  nw.last = null;
  nw.timer = setInterval(async () => {
    const r = await systemTask('traffic');
    const m = (r.stdout || '').trim().match(/(\d+)\s+(\d+)/);
    if (!m) return;
    const rx = +m[1], tx = +m[2], now = Date.now();
    if (nw.last) {
      const dt = (now - nw.last.t) / 1000;
      const dn = Math.max(0, (rx - nw.last.rx) / dt), up = Math.max(0, (tx - nw.last.tx) / dt);
      $('#nw-down').textContent = fmt(dn) + '/s';
      $('#nw-up').textContent = fmt(up) + '/s';
      $('#nw-down-bar').style.width = Math.min(100, dn / (1048576) * 100).toFixed(0) + '%';
      $('#nw-up-bar').style.width = Math.min(100, up / (524288) * 100).toFixed(0) + '%';
    }
    nw.last = { rx, tx, t: now };
  }, 1500);
}

function nwStopSpeed() {
  if (nw.timer) clearInterval(nw.timer);
  nw.timer = null;
  nw.last = null;
}

async function nwPorts() {
  $('#nw-right-title').textContent = '端口占用（监听中的连接）';
  $('#nw-out').textContent = '正在读取…';
  const r = await systemTask('ports');
  $('#nw-out').textContent = (r.stdout || '').trim() || '未读取到监听端口。';
}

async function nwPing() {
  const host = $('#nw-ping').value.trim();
  if (!host) return ui.toast('请输入域名或 IP', 'warn');
  $('#nw-right-title').textContent = 'Ping ' + host;
  $('#nw-out').textContent = '正在 ping…';
  const r = await systemTask('ping', { host });
  $('#nw-out').textContent = (r.out || '').trim();
}

$('#nw-scan').addEventListener('click', () => { nwInfo(); nwStartSpeed(); });
$('#nw-ports').addEventListener('click', nwPorts);
$('#nw-pingbtn').addEventListener('click', nwPing);
$('#nw-ping').addEventListener('keydown', e => { if (e.key === 'Enter') nwPing(); });
let nwLoaded = false;

/* ============================================================
 * v2.3 —— 深度清理（空文件夹 / 失效快捷方式）
 * ============================================================ */
const dc = { items: [], busy: false };

async function dcScanEmpty() {
  const dir = $('#dc-dir').value;
  if (!dir || !await exists(dir)) return ui.toast('请先选择要扫描的目录', 'warn');
  dc.items = []; dc.busy = true;
  $('#dc-scan').disabled = true; $('#dc-clean').disabled = true;
  $('#dc-status').textContent = '正在扫描空文件夹…';
  let emptyDirs;
  try { emptyDirs = await scanEmptyDirs(dir); }
  catch (e) { $('#dc-status').textContent = e.message; dcRender(); return; }
  finally { dc.busy = false; $('#dc-scan').disabled = false; }
  for (const d of emptyDirs) dc.items.push({ type: '空文件夹', path: d, note: '不含任何文件', kind: 'dir' });

  dcRender();
  $('#dc-status').textContent = `找到 ${emptyDirs.length} 个空文件夹。`;
  $('#dc-clean').disabled = !dc.items.length;
}

async function dcScanShortcuts() {
  dc.items = []; dc.busy = true;
  $('#dc-shortcuts').disabled = true; $('#dc-clean').disabled = true;
  $('#dc-status').textContent = '正在扫描失效快捷方式…';
  const r = await systemTask('shortcuts');
  for (const x of parseJsonArray(r.stdout || r.out))
    dc.items.push({ type: '失效快捷方式', path: x.lnk, note: '目标不存在', kind: 'file' });
  dc.busy = false; $('#dc-shortcuts').disabled = false;
  dcRender();
  $('#dc-status').textContent = `找到 ${dc.items.length} 个失效快捷方式（目标程序已被删除/卸载）。`;
  $('#dc-clean').disabled = !dc.items.length;
}

function dcRender() {
  $('#dc-table tbody').innerHTML = dc.items.map((it, i) => `
    <tr>
      <td><input type="checkbox" data-idx="${i}" checked></td>
      <td><span class="tag ${it.kind === 'dir' ? '' : 'orange'}">${esc(it.type)}</span></td>
      <td class="dim" title="${esc(it.path)}">${esc(it.path)}</td>
      <td class="dim">${esc(it.note)}</td>
    </tr>`).join('') || '<tr><td colspan="4" style="text-align:center;padding:24px" class="dim">未发现可清理项</td></tr>';
  dc.items.forEach((it, i) => it.checked = true);
  $('#dc-table tbody').querySelectorAll('input').forEach(cb =>
    cb.addEventListener('change', () => dc.items[cb.dataset.idx].checked = cb.checked));
  $('#dc-all').checked = true;
}

async function dcClean() {
  const picked = dc.items.filter(i => i.checked);
  if (!picked.length) return ui.toast('没有勾选任何项目', 'warn');
  if (!await ui.confirm('深度清理', `将删除 <b>${picked.length}</b> 项（空文件夹直接删除，失效快捷方式移入回收站）。`, { okText: '清理', danger: true })) return;
  ui.busy(true, '正在清理…');
  const toRecycle = picked.filter(i => i.kind === 'file').map(i => i.path);
  const removed = await invoke('remove_empty', { paths: picked.filter(i => i.kind === 'dir').map(i => i.path) });
  const dirOk = removed.length;
  let fileRes = { ok: 0, removed: [] };
  if (toRecycle.length) fileRes = await recycleFiles(toRecycle);
  ui.busy(false);
  const gone = new Set([...removed, ...fileRes.removed]);
  dc.items = dc.items.filter(i => !gone.has(i.path));
  dcRender();
  $('#dc-clean').disabled = !dc.items.length;
  ui.toast(`✅ 已清理 ${dirOk} 个空文件夹、${fileRes.ok} 个失效快捷方式`, 'success', 4500);
}

$('#dc-browse').addEventListener('click', async () => {
  const p = await desktop.pickFolder('选择要深度扫描的目录');
  if (p) $('#dc-dir').value = p;
});
$('#dc-scan').addEventListener('click', dcScanEmpty);
$('#dc-shortcuts').addEventListener('click', dcScanShortcuts);
$('#dc-clean').addEventListener('click', dcClean);
$('#dc-all').addEventListener('change', () => {
  const on = $('#dc-all').checked;
  dc.items.forEach(i => i.checked = on);
  $('#dc-table tbody').querySelectorAll('input[data-idx]').forEach(cb => cb.checked = on);
});

/* ============================================================
 * v2.3 —— 右键菜单管理
 * ============================================================ */
const cx = { items: [], sel: -1 };

async function cxLoad() {
  $('#cx-status').textContent = '正在读取右键菜单项…';
  cx.items = []; cx.sel = -1;
  const r = await systemTask('contextMenu');
  const sys = /^(open|edit|print|runas|find|explore|cmd|pintohome|pintostartscreen|windows\.|properties)/i;
  for (const x of parseJsonArray(r.stdout || r.out)) {
    if (x.enabled && sys.test(x.name)) continue; // 隐藏系统内置项
    cx.items.push(x);
  }
  cxRender();
  $('#cx-count').textContent = `共 ${cx.items.length} 项（${cx.items.filter(i => i.enabled).length} 项启用）`;
  $('#cx-status').textContent = '';
}

function cxRender() {
  $('#cx-table tbody').innerHTML = cx.items.map((it, i) => `
    <tr data-idx="${i}">
      <td>${it.enabled ? '<span class="tag green">启用</span>' : '<span class="tag">已禁用</span>'}</td>
      <td title="${esc(it.disp || it.name)}">${esc((it.disp || it.name).replace(/&/g, ''))}</td>
      <td class="dim">${esc(it.loc)}</td>
      <td class="dim" title="${esc(it.cmd)}">${esc(it.cmd)}</td>
    </tr>`).join('') || '<tr><td colspan="4" style="text-align:center;padding:24px" class="dim">未发现第三方右键项</td></tr>';
  cx.sel = -1;
}

async function cxToggle(disable) {
  if (cx.sel < 0) return ui.toast('请先选中一项', 'warn');
  const it = cx.items[cx.sel];
  if (it.enabled !== disable) return ui.toast(disable ? '该项已禁用' : '该项已启用', 'warn');
  try {
    const r = await systemTask('toggleContext', { item: it, disable });
    if (r.code) throw new Error(r.stderr || r.out);
    await cxLoad();
    ui.toast(disable ? `已禁用「${esc(it.disp || it.name)}」` : `已启用「${esc(it.disp || it.name)}」`, 'success');
  } catch (e) { ui.toast((disable ? '禁用' : '启用') + '失败：' + esc(e.message || e), 'error', 5000); }
}

$('#cx-refresh').addEventListener('click', cxLoad);
$('#cx-disable').addEventListener('click', () => cxToggle(true));
$('#cx-enable').addEventListener('click', () => cxToggle(false));
bindRowSelect($('#cx-table tbody'), i => cx.sel = i);
let cxLoaded = false;

/* v2.3 懒加载 */
window.addEventListener('page-show', e => {
  if (e.detail === 'diskhealth') { /* 手动触发 */ }
  if (e.detail === 'network') {
    if (!nwLoaded) { nwLoaded = true; nwInfo(); }
    nwStartSpeed();
  } else nwStopSpeed();
  if (e.detail === 'ctxmenu' && !cxLoaded) { cxLoaded = true; cxLoad(); }
});

/* ============================================================
 * v2.4 —— 注册表清理（保守：仅清失效引用，先备份 .reg）
 * ============================================================ */
const rg = { items: [], busy: false };

async function rgScan() {
  if (rg.busy) return;
  rg.busy = true; $('#rg-scan').disabled = true; $('#rg-clean').disabled = true;
  $('#rg-status').textContent = '正在扫描注册表失效引用…';
  rg.items = [];
  const r = await systemTask('registry');
  if (r.code) { rg.busy = false; $('#rg-scan').disabled = false; rgRender(); $('#rg-status').textContent = '注册表扫描失败，请检查系统权限。'; return; }
  rg.items = parseJsonArray(r.stdout || r.out).map(x => ({ ...x, checked: true }));
  rg.busy = false; $('#rg-scan').disabled = false;
  rgRender();
  $('#rg-total').textContent = rg.items.length ? `发现 ${rg.items.length} 个失效项` : '';
  $('#rg-status').textContent = rg.items.length ? '扫描完成。清理前会自动导出 .reg 备份文件。' : '未发现失效的注册表引用，注册表很干净 🎉';
  $('#rg-clean').disabled = !rg.items.length;
}

function rgRender() {
  $('#rg-table tbody').innerHTML = rg.items.map((it, i) => `
    <tr>
      <td><input type="checkbox" data-idx="${i}" ${it.checked ? 'checked' : ''}></td>
      <td><span class="tag orange">${esc(it.type)}</span></td>
      <td title="${esc(it.name)}">${esc(it.name)}</td>
      <td class="dim" title="${esc(it.reason)}">${esc(it.reason)}</td>
    </tr>`).join('') || '<tr><td colspan="4" style="text-align:center;padding:24px" class="dim">未发现失效项</td></tr>';
  $('#rg-table tbody').querySelectorAll('input').forEach(cb =>
    cb.addEventListener('change', () => rg.items[cb.dataset.idx].checked = cb.checked));
  $('#rg-all').checked = rg.items.length > 0;
}

async function rgClean() {
  const picked = rg.items.filter(i => i.checked);
  if (!picked.length) return ui.toast('没有勾选任何项目', 'warn');
  if (!await ui.confirm('清理注册表', `将清理 <b>${picked.length}</b> 个失效项。<br><span class="dim">清理前会先导出 .reg 备份到数据目录，若有异常可双击备份还原。</span>`, { okText: '备份并清理', danger: true })) return;
  ui.busy(true, '正在导出备份并清理…');
  const stamp = new Date().toISOString().replace(/\D/g, '');
  let ok = 0, fail = 0;
  for (let i = 0; i < picked.length; i++) {
    const it = picked[i];
    ui.busy(true, `正在备份并清理 ${i + 1}/${picked.length}…`);
    const deleted = await systemTask('cleanRegistry', { path: it.path, value: it.valname, stamp, index: i });
    if (deleted.code === 0) ok++; else fail++;
  }
  ui.busy(false);
  await rgScan();
  ui.toast(`✅ 已清理 ${ok} 个失效项，独立 .reg 备份已保存` + (fail ? `（${fail} 个失败或未执行）` : ''), fail ? 'warn' : 'success', 5000);
}

$('#rg-scan').addEventListener('click', rgScan);
$('#rg-clean').addEventListener('click', rgClean);
$('#rg-all').addEventListener('change', () => {
  const on = $('#rg-all').checked;
  rg.items.forEach(i => i.checked = on);
  $('#rg-table tbody').querySelectorAll('input[data-idx]').forEach(cb => cb.checked = on);
});
let rgLoaded = false;

/* ============================================================
 * v2.4 —— 一键优化（可逆系统调优）
 * ============================================================ */
const OPT_ITEMS = [
  ['power', '高性能电源计划', '切换到高性能电源方案，减少 CPU 降频带来的卡顿'],
  ['visual', '视觉效果偏向性能', '关闭部分窗口动画与阴影，不影响字体清晰度'],
  ['menushow', '加快菜单弹出速度', '缩短菜单展开延迟'],
  ['bgapps', '关闭后台应用', '禁止 UWP 应用在后台自动运行'],
  ['gamebar', '关闭 Xbox Game Bar', '关闭游戏栏与后台录制'],
].map(([id, name, desc]) => ({ id, name, desc }));
async function readOptions() {
  const r = await systemTask('readOptions');
  if (r.code) throw new Error(r.stderr || r.out);
  const values = JSON.parse(r.stdout);
  const active = {
    power: /^8c5e7fda/i.test(values.power), visual: values.visual === 2,
    menushow: values.menushow === '0', bgapps: values.bgapps === 1,
    gamebar: values.gamebar.n === 0 && values.gamebar.d === 0,
  };
  return { values, active };
}
const op = { state: {} };
let optBackups = loadConfig().optBackups || {};

function saveOptBackups() {
  const cfg = loadConfig();
  cfg.optBackups = optBackups;
  return saveConfig(cfg);
}

async function opRefresh() {
  $('#op-status').textContent = '正在读取当前设置…';
  try { op.state = (await readOptions()).active; } catch { $('#op-status').textContent = '无法读取系统设置'; return; }
  opRender();
  const on = Object.values(op.state).filter(Boolean).length;
  $('#op-hint').textContent = `已优化 ${on}/${OPT_ITEMS.length} 项`;
  $('#op-status').textContent = '勾选想启用的优化项，取消勾选可还原。';
}

function opRender() {
  $('#op-list').innerHTML = OPT_ITEMS.map(it => `
    <div class="jk-row">
      <input type="checkbox" data-id="${it.id}" ${op.state[it.id] ? 'checked' : ''}>
      <div class="jk-info">
        <div class="jk-name">${esc(it.name)}${op.state[it.id] ? ' <span class="tag green">已启用</span>' : ''}</div>
        <div class="jk-desc">${esc(it.desc)}</div>
      </div>
    </div>`).join('');
  $('#op-list').querySelectorAll('input').forEach(cb =>
    cb.addEventListener('change', () => op.state[cb.dataset.id] = cb.checked));
}

async function opApply() {
  $('#op-apply').disabled = true;
  ui.busy(true, '正在应用优化设置…');
  let changed = 0, failed = 0;
  let options;
  try { options = await readOptions(); } catch { ui.busy(false); $('#op-apply').disabled = false; return ui.toast('无法读取原设置，已取消', 'error'); }
  for (const it of OPT_ITEMS) {
    const want = !!op.state[it.id];
    const cur = options.active[it.id];
    if (want === cur) continue;
    try {
      const hasBackup = Object.prototype.hasOwnProperty.call(optBackups, it.id);
      if (want && !hasBackup) {
        const backup = options.values[it.id];
        if (it.id === 'power' && !backup) throw new Error('无法读取当前电源方案');
        optBackups[it.id] = backup;
        try { await saveOptBackups(); } catch (e) { delete optBackups[it.id]; throw e; }
      }
      if (!want && !hasBackup) throw new Error('旧版本未保存该项原设置，已避免猜测性还原');
      const result = await systemTask('writeOption', { id: it.id, want, backup: optBackups[it.id] });
      if (result && result.code !== 0) throw new Error(result.stderr || result.out || '命令执行失败');
      changed++;
      if (!want) { delete optBackups[it.id]; await saveOptBackups(); }
    } catch { failed++; }
  }
  ui.busy(false); $('#op-apply').disabled = false;
  await opRefresh();
  const message = changed ? `✅ 已应用 ${changed} 项更改（部分需重启或重开资源管理器生效）` : '设置无变化';
  ui.toast(message + (failed ? `<br><span class="dim">${failed} 项未执行；缺少原设置备份时不会猜测性还原</span>` : ''), failed ? 'warn' : 'success', 5000);
}

$('#op-apply').addEventListener('click', opApply);
$('#op-refresh').addEventListener('click', opRefresh);
let opLoaded = false;

/* ============================================================
 * v2.4 —— 每周自动清理（计划任务）
 * ============================================================ */
async function autocleanStatus() {
  const r = await systemTask('scheduleStatus');
  return /YES/.test(r.stdout || '');
}
async function autocleanSet(on) {
  if (on && !await ui.confirm('开启每周清理', '每周日凌晨 3 点清理临时目录顶层文件并清空回收站。清空后无法恢复。', { danger: true })) return null;
  const r = await systemTask('schedule', { on });
  return !r.code;
}
(async () => {
  const sw = $('#set-autoclean');
  if (!sw) return;
  sw.checked = await autocleanStatus();
  sw.addEventListener('change', async () => {
    sw.disabled = true;
    const ok = await autocleanSet(sw.checked);
    sw.disabled = false;
    if (ok === null) { sw.checked = false; return; }
    if (ok) ui.toast(sw.checked ? '已开启每周日凌晨 3 点自动清理' : '已关闭自动清理', 'success');
    else { ui.toast('设置失败（需管理员权限）', 'error'); sw.checked = !sw.checked; }
  });
})();

/* v2.4 懒加载 */
window.addEventListener('page-show', e => {
  if (e.detail === 'regclean' && !rgLoaded) { rgLoaded = true; rgScan(); }
  if (e.detail === 'optimize' && !opLoaded) { opLoaded = true; opRefresh(); }
});

/* ============================================================
 * v2.5 —— 页面切换时卡片错位入场
 * ============================================================ */
window.addEventListener('page-show', e => {
  const cardPages = ['home', 'hardware', 'tools', 'diskhealth', 'optimize'];
  if (cardPages.includes(e.detail)) {
    const host = document.getElementById('page-' + e.detail);
    if (host) ui.stagger(host);
  }
});

/* ============================================================
 * v3.4 —— 自定义背景（图片 / 视频 · 亮暗分设 · 模糊 · 遮罩）
 * ============================================================ */
async function bgToUrl(p) {
  if (!p) return '';
  if (/^https:/i.test(p)) return new URL(p).href;
  if (!/^[a-z]:[\\/]/i.test(p)) return '';
  await invoke('allow_background', { path: p });
  return convertFileSrc(p);
}

let bgVersion = 0;
async function applyBg() {
  const generation = ++bgVersion;
  const b = (loadConfig().bg) || {};
  const bg = $('#app-bg'), mask = $('#app-bg-mask');
  if (!bg || !mask) return;
  clearInterval(window._bgTimer); window._bgTimer = null;
  bg.innerHTML = ''; bg.style.backgroundImage = '';
  const dark = document.documentElement.dataset.theme === 'dark';
  const src = dark ? (b.dark || b.light) : (b.light || b.dark);
  if (!b.enabled || !src) { document.documentElement.classList.remove('has-bg'); return; }
  document.documentElement.classList.add('has-bg');
  const url = await bgToUrl(src.trim()).catch(() => '');
  if (generation !== bgVersion) return;
  if (!url) { document.documentElement.classList.remove('has-bg'); return; }
  if (b.type === 'video') {
    const v = document.createElement('video');
    v.src = url; v.autoplay = true; v.loop = true; v.muted = true;
    v.setAttribute('playsinline', ''); v.setAttribute('disablepictureinpicture', '');
    bg.appendChild(v);
  } else {
    bg.style.backgroundImage = `url("${url}")`;
  }
  const blur = Math.max(0, parseInt(b.blur) || 0);
  const filt = blur > 0 ? `blur(${blur}px)` : '';
  const tf = blur > 0 ? 'scale(1.08)' : '';
  bg.style.filter = filt; bg.style.transform = tf;
  const bg2 = $('#app-bg2'); if (bg2) { bg2.style.filter = filt; bg2.style.transform = tf; bg2.style.opacity = '0'; }
  let ov = parseInt(b.overlay) || 0; ov = Math.max(-100, Math.min(100, ov));
  mask.style.background = ov > 0 ? `rgba(0,0,0,${ov / 100})`
    : ov < 0 ? `rgba(255,255,255,${-ov / 100})` : 'transparent';

  // 图片背景每 30 秒交叉淡入切换（配合随机图 API 可自动换壁纸）
  if (b.enabled && /^https:/i.test(url) && b.type === 'image') {
    window._bgTimer = setInterval(bgRotate, 30000);
  }
}
window.applyBg = applyBg;

async function bgRotate() {
  if (!document.documentElement.classList.contains('has-bg')) return;
  const b = (loadConfig().bg) || {};
  if (b.type !== 'image') return;
  const dark = document.documentElement.dataset.theme === 'dark';
  const src = dark ? (b.dark || b.light) : (b.light || b.dark);
  if (!src) return;
  const u = await bgToUrl(src.trim()).catch(() => '');
  if (!/^https:/i.test(u)) return;
  const nu = u + (u.includes('?') ? '&' : '?') + '_dm=' + Date.now();
  const bg = $('#app-bg'), bg2 = $('#app-bg2');
  const img = new Image();
  img.onload = () => {
    bg2.style.backgroundImage = `url("${nu}")`;
    bg2.style.filter = bg.style.filter; bg2.style.transform = bg.style.transform;
    bg2.style.opacity = '1';
    setTimeout(() => { bg.style.backgroundImage = `url("${nu}")`; bg2.style.opacity = '0'; }, 950);
  };
  img.onerror = () => {};
  img.src = nu;
}

function bgLoadUI() {
  const b = (loadConfig().bg) || {};
  $('#bg-enable').checked = !!b.enabled;
  $('#bg-type').value = b.type || 'image';
  $('#bg-light').value = b.light || '';
  $('#bg-dark').value = b.dark || '';
  $('#bg-blur').value = b.blur ?? 0;
  $('#bg-overlay').value = b.overlay ?? 0;
}
function bgSave() {
  const cfg = loadConfig();
  cfg.bg = {
    enabled: $('#bg-enable').checked,
    type: $('#bg-type').value,
    light: $('#bg-light').value.trim(),
    dark: $('#bg-dark').value.trim(),
    blur: parseInt($('#bg-blur').value) || 0,
    overlay: parseInt($('#bg-overlay').value) || 0,
  };
  saveConfig(cfg);
  applyBg();
}
$('#bg-enable').addEventListener('change', bgSave);
$('#bg-type').addEventListener('change', bgSave);
$('#bg-blur').addEventListener('change', bgSave);
$('#bg-overlay').addEventListener('change', bgSave);
$('#bg-apply').addEventListener('click', () => { bgSave(); ui.toast('背景设置已应用', 'success'); });
$('#bg-light-pick').addEventListener('click', async () => {
  const f = await desktop.pickFiles('选择浅色模式背景文件');
  if (f && f[0]) { $('#bg-light').value = f[0]; bgSave(); }
});
$('#bg-dark-pick').addEventListener('click', async () => {
  const f = await desktop.pickFiles('选择深色模式背景文件');
  if (f && f[0]) { $('#bg-dark').value = f[0]; bgSave(); }
});
window.addEventListener('theme-change', applyBg);
bgLoadUI();
applyBg();
