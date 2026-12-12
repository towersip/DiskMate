/* 垃圾清理。仅保存当前页和勾选差异，文件清单由 Rust 保管。 */
const jkGroups = { all: '全部占用', suggest: '建议清理', review: '需确认', system: '系统管理' };
const jkRules = [
  ['installers', '下载的安装包与镜像', 'review', '从下载和桌面顶层按文件名识别。确认已安装且不再需要离线重装，便携软件和不认识的文件请保留。'],
  ['appUpdates', '软件更新缓存', 'review', '更新器和临时目录中的安装包。确认更新完成、软件已退出后再移除，可能需重新下载。近期 7 天保留。'],
  ['browser', '浏览器缓存', 'suggest', 'Chrome 和 Edge 的网页、代码和图形缓存。建议先退出浏览器，清理后网页会重新加载资源。'],
  ['graphics', '显卡着色器缓存', 'suggest', 'DirectX、NVIDIA 和 AMD 的缓存可重建，首次运行游戏时可能稍慢。'],
  ['icons', '缩略图与图标缓存', 'suggest', '资源管理器会重新生成预览图，原始图片和文档不受影响。'],
  ['userTemp', '用户临时文件', 'review', '本地应用的临时目录可能有未保存的工作。关闭软件并核对明细，仅可选至少 7 天未修改的文件。'],
  ['systemTemp', '系统临时文件', 'review', 'Windows 和安装程序的临时文件。避开安装、升级期间，仅可选至少 7 天未修改的文件。'],
  ['package', '开发工具缓存', 'review', 'npm、pip 和 Yarn 下载的依赖。下次安装可能重新下载，离线开发时建议保留。'],
  ['crash', '崩溃转储与错误报告', 'review', '用于分析蓝屏和软件崩溃。问题已解决且无需提交诊断报告时再清理。'],
  ['logs', 'Windows 诊断日志', 'review', '系统安装与升级的记录。正在排查故障时请保留。'],
  ['recycle', '回收站', 'review', '包含之前删除的文件。单独清空后无法还原，请先确认没有要找回的内容。'],
  ['updates', 'Windows 更新缓存', 'system', '系统可能仍在使用下载的更新。请先完成更新和重启，再用 Windows 磁盘清理检查。'],
  ['maintenance', '安装与修复缓存', 'system', 'Windows Installer 和 Package Cache 可能用于修复、更新或卸载软件。建议保留，可通过卸载不用的软件腾出空间。'],
];

function jkCategories() {
  return jkRules.map(([key, name, group, desc]) => ({
    key, name, group, desc, individual: key === 'installers' || key === 'appUpdates',
    size: -1, count: 0, eligibleCount: 0, eligibleSize: 0, failed: 0,
    all: false, changes: new Map(), selected: 0, bytes: 0,
  }));
}

const jk = { cats: jkCategories(), busy: false, scanned: false, filter: 'all', detail: null, scroll: 0 };

function jkSelect(c, all) {
  c.all = all && !c.individual && c.eligibleCount > 0;
  c.changes.clear();
  c.selected = c.all ? c.eligibleCount : 0;
  c.bytes = c.all ? c.eligibleSize : 0;
}

function jkSummary() {
  const total = jk.cats.reduce((n, c) => n + c.bytes, 0);
  const count = jk.cats.reduce((n, c) => n + c.selected, 0);
  $('#jk-scan').disabled = jk.busy;
  $('#jk-scan').textContent = jk.scanned ? '重新扫描' : '开始扫描';
  $('#jk-clear').disabled = $('#jk-clean').disabled = jk.busy || !count;
  $('#jk-recommend').disabled = jk.busy || !jk.scanned;
  $('#jk-total').textContent = jk.scanned ? `已选 ${count.toLocaleString()} 个 · ${fmt(total)}` : '';
}

function jkRender() {
  jkSummary();
  $('#jk-filters').innerHTML = Object.entries(jkGroups).map(([group, label]) => {
    const items = jk.cats.filter(c => group === 'all' || c.group === group);
    const size = items.reduce((n, c) => n + Math.max(c.size, 0), 0);
    return `<button class="gray" data-group="${group}" aria-pressed="${jk.filter === group}">
      ${label}<strong>${items.some(c => c.size >= 0) ? fmt(size) : '—'}</strong></button>`;
  }).join('');
  if (jk.detail) return jkRenderPage();
  const list = jk.cats.filter(c => jk.filter === 'all' || c.group === jk.filter);
  if (jk.scanned && !jk.busy) list.sort((a, b) => b.size - a.size);
  $('#jk-list').innerHTML = list.map(c => {
    const bulk = !c.individual && c.group !== 'system' && c.key !== 'recycle';
    const size = c.scanning ? '<span class="spin"></span>' : c.error ? '未读取' : c.size < 0 ? '未扫描' : fmt(c.size);
    const protectedCount = c.group === 'system' ? 0 : c.count - c.eligibleCount;
    const info = [
      c.count ? c.count.toLocaleString() + ' 个文件' : '',
      protectedCount ? `近期保留 ${protectedCount.toLocaleString()} 个` : '',
      c.selected ? `已选 ${c.selected.toLocaleString()} 个 · ${fmt(c.bytes)}` : '',
      c.failed ? `${c.failed} 处无法读取` : '',
      c.error ? esc(c.error) : '',
    ].filter(Boolean).join('　');
    const action = c.key === 'recycle' ? '清空' : c.individual ? '逐个查看' : '明细';
    return `<div class="jk-row" data-key="${c.key}">
      ${bulk ? `<input type="checkbox" aria-label="选择${c.name}" ${c.selected ? 'checked' : ''}
        ${jk.busy || !c.eligibleCount ? 'disabled' : ''}>` : '<span class="jk-spacer"></span>'}
      <div class="jk-info">
        <div class="jk-name">${c.name}<span class="jk-badge ${c.group}">${jkGroups[c.group]}</span></div>
        <div class="jk-desc">${c.desc}</div>
        ${info ? `<div class="jk-meta">${info}</div>` : ''}
      </div>
      <div class="jk-size">${size}</div>
      <button class="mini-btn" data-action="view" aria-label="${c.name} · ${action}" ${jk.busy || c.size <= 0 ? 'disabled' : ''}>${action}</button>
    </div>`;
  }).join('');
  for (const cb of $$('#jk-list input')) {
    const c = jkCategory(cb);
    cb.indeterminate = c.selected > 0 && c.selected < c.eligibleCount;
  }
}

function jkCategory(el) {
  const key = el.closest('[data-key]')?.dataset.key;
  return jk.cats.find(c => c.key === key);
}

async function jkOpen(c, offset = 0) {
  const detail = { c, offset, files: null };
  if (!jk.detail) jk.scroll = $('#jk-list').scrollTop;
  jk.detail = detail;
  jkRenderPage();
  $('#jk-list').scrollTop = 0;
  try {
    const files = await invoke('junk_page', { key: c.key, id: c.id, offset });
    if (jk.detail !== detail) return;
    detail.files = files;
    jkRenderPage();
    $('#jk-list [data-action="back"]').focus({ preventScroll: true });
  } catch (e) {
    if (jk.detail !== detail) return;
    jkBack();
    ui.toast(esc(e), 'error');
  }
}

function jkBack() {
  const key = jk.detail?.c.key;
  jk.detail = null;
  jkRender();
  $('#jk-list').scrollTop = jk.scroll;
  $(`#jk-list [data-key="${key}"] button`)?.focus({ preventScroll: true });
}

function jkFileHint(c, f) {
  if (c.group === 'system') return '系统管理';
  if (c.key === 'appUpdates') {
    const source = f.path.match(/\\([^\\]+)-updater\\/i)?.[1] ||
      f.path.match(/\\(EdgeUpdate|SquirrelTemp|Google)\\/i)?.[1] || '临时目录';
    return source + (f.eligible ? ' · 确认更新完成后再移除' : ' · 近期保留');
  }
  if (c.key === 'installers') {
    if (/\.exe$/i.test(f.path)) return '根据文件名识别，可能是独立程序';
    if (/\.iso$/i.test(f.path)) return '光盘镜像，请检查是否还需挂载或重装';
    return '安装或补丁包，请核对是否需要离线副本';
  }
  return f.eligible ? '' : '近期保留';
}

function jkRenderPage() {
  const { c, files, offset } = jk.detail;
  const note = c.individual ? '逐个勾选后移入回收站' : c.group === 'system' ? '仅查看' : '勾选的文件将永久删除';
  $('#jk-list').innerHTML = `<div class="jk-detail-head">
    <button class="mini-btn" data-action="back">‹ 返回分类</button>
    <strong>${c.name}</strong><span class="spacer"></span>
    ${c.key === 'updates' ? '<button class="mini-btn" data-action="windows">Windows 磁盘清理</button>' : ''}
    ${files ? `<small>${offset + 1}–${offset + files.length} / ${c.count.toLocaleString()}</small>
    <button class="mini-btn" data-action="prev" ${offset === 0 ? 'disabled' : ''}>上一页</button>
    <button class="mini-btn" data-action="next" ${offset + files.length >= c.count ? 'disabled' : ''}>下一页</button>` : ''}
    </div>
    <div class="jk-tip"><b>${note}。</b>${c.desc}</div>
    ${files ? files.map((f, i) => {
      const checked = f.eligible && c.all !== c.changes.has(f.index);
      const name = esc(path.basename(f.path));
      const date = f.mtime ? new Date(f.mtime).toLocaleDateString('zh-CN') : '时间未知';
      const reason = esc(jkFileHint(c, f));
      return `<div class="jk-file" data-file="${i}">
        <input type="checkbox" aria-label="选择${name}" ${checked ? 'checked' : ''} ${f.eligible ? '' : 'disabled'}>
        <div class="jk-info">
          <bdi>${name}</bdi>
          <div class="jk-desc" title="${esc(f.path)}">${esc(path.dirname(f.path))}</div>
          <small>${date} 修改${reason ? '　·　' + reason : ''}</small>
        </div>
        <strong>${fmt(f.size)}</strong>
        <button class="mini-btn" data-action="locate" aria-label="定位${name}">位置</button>
      </div>`;
    }).join('') : '<div class="jk-tip">正在读取文件…</div>'}`;
}

async function jkMeasure(c) {
  jkSelect(c, false);
  c.error = '';
  c.scanning = true;
  jkRender();
  try {
    if (c.key === 'recycle') {
      const r = await systemTask('binSize');
      if (r.code || !/^\d+$/.test(r.stdout.trim())) throw new Error('无法读取回收站');
      c.size = Number(r.stdout);
    } else {
      Object.assign(c, await invoke('scan_junk', { key: c.key }));
    }
  } catch (e) {
    Object.assign(c, { size: -1, count: 0, eligibleCount: 0, eligibleSize: 0, failed: 0,
      error: String(e.message || e) });
  } finally {
    c.scanning = false;
  }
}

async function jkScan() {
  if (jk.busy) return;
  Object.assign(jk, { busy: true, cats: jkCategories(), scanned: false, detail: null, filter: 'all' });
  $('#jk-list').scrollTop = 0;
  try {
    for (const [index, c] of jk.cats.entries()) {
      $('#jk-status').textContent = `正在扫描 ${index + 1}/${jk.cats.length} · ${c.name}…`;
      await jkMeasure(c);
      jkSelect(c, c.group === 'suggest');
    }
    jk.scanned = true;
    const partial = jk.cats.some(c => c.error || c.failed);
    $('#jk-status').textContent = (partial ? '部分位置无法读取。' : '扫描完成。') +
      '按占用从大到小排列。系统管理和近期保留的文件不参与清理。';
  } finally {
    jk.busy = false;
    jkRender();
  }
}

async function jkEmpty(c) {
  if (!await ui.confirm('单独清空回收站', '将永久删除当前回收站内的全部内容，包括扫描后移入的文件。此操作无法撤销。', { okText: '永久清空', danger: true })) return;
  jk.busy = true;
  jkRender();
  try {
    const r = await systemTask('emptyBin');
    await jkMeasure(c);
    $('#jk-status').textContent = r.code || c.size !== 0 ? '回收站未完全清空或无法核实，请在系统中检查。' : '回收站已清空。';
  } finally {
    jk.busy = false;
    jkRender();
  }
}

async function jkClean() {
  if (jk.busy) return;
  const picked = jk.cats.filter(c => c.selected);
  if (!picked.length) return;
  const permanent = picked.filter(c => !c.individual);
  const recycle = picked.filter(c => c.individual);
  const describe = list => list.map(c => `<div>${c.name} · ${c.selected} 个 · ${fmt(c.bytes)}</div>` +
    (c.individual ? [...c.changes.values()].map(p => `<div><small>${esc(p)}</small></div>`).join('') : '')).join('');
  const body = [
    permanent.length ? `<b>永久删除，无法从回收站恢复</b>${describe(permanent)}` : '',
    recycle.length ? `<b>移入回收站，暂不释放空间</b><br>
      请确认安装或更新已经完成。若 Windows 提示永久删除，建议取消。每周自动清理若已启用，会清空回收站。${describe(recycle)}` : '',
  ].filter(Boolean).join('<br>');
  if (!await ui.confirm('确认清理所选文件', body, { okText: '确认清理', danger: true })) return;
  jk.busy = true;
  jk.detail = null;
  let deleted = 0, recycled = 0, skipped = 0;
  try {
    for (const c of picked) {
      $('#jk-status').textContent = `正在清理 · ${c.name}…`;
      c.scanning = true;
      jkRender();
      try {
        const result = await invoke('clean_junk', { key: c.key, id: c.id, selectAll: c.all, indices: [...c.changes.keys()] });
        if (c.individual) recycled += result.size;
        else deleted += result.size;
        skipped += result.failed;
      } catch (e) {
        skipped += c.selected;
        ui.toast(esc(e), 'error');
      }
      await jkMeasure(c);
    }
    if (recycle.length) await jkMeasure(jk.cats.find(c => c.key === 'recycle'));
    const result = [deleted ? `已删除 ${fmt(deleted)}` : '', recycled ? `已移入回收站 ${fmt(recycled)}，清空后才释放空间` : '',
      skipped ? `跳过 ${skipped} 个文件（已变化、被占用或无法处理）` : ''].filter(Boolean).join('。');
    $('#jk-status').textContent = result;
    ui.toast(result, skipped ? 'warn' : 'success', 5000);
  } finally {
    jk.busy = false;
    jkRender();
  }
}

$('#jk-filters').addEventListener('click', e => {
  const btn = e.target.closest('[data-group]');
  if (!btn) return;
  jk.filter = btn.dataset.group;
  jk.detail = null;
  jkRender();
  $('#jk-list').scrollTop = 0;
});
$('#jk-list').addEventListener('change', e => {
  if (jk.busy || !e.target.matches('input[type=checkbox]')) return;
  if (jk.detail) {
    const { c, files } = jk.detail;
    const f = files[e.target.closest('[data-file]').dataset.file];
    if (!f.eligible) return;
    if (c.all === e.target.checked) c.changes.delete(f.index);
    else c.changes.set(f.index, f.path);
    const delta = e.target.checked ? 1 : -1;
    c.selected += delta;
    c.bytes += delta * f.size;
    jkSummary();
  } else {
    const c = jkCategory(e.target);
    jkSelect(c, e.target.checked);
    jkRender();
    $(`#jk-list [data-key="${c.key}"] input`).focus({ preventScroll: true });
  }
});
$('#jk-list').addEventListener('click', async e => {
  const action = e.target.closest('button')?.dataset.action;
  if (!action || jk.busy) return;
  const d = jk.detail;
  if (action === 'view') {
    const c = jkCategory(e.target);
    if (c.key === 'recycle') await jkEmpty(c);
    else await jkOpen(c);
  } else if (action === 'back') jkBack();
  else if (action === 'next') await jkOpen(d.c, d.offset + d.files.length);
  else if (action === 'prev') await jkOpen(d.c, Math.max(0, d.offset - 30));
  else if (action === 'locate') await desktop.showInFolder(d.files[e.target.closest('[data-file]').dataset.file].path);
  else if (action === 'windows' && (await systemTask('cleanmgr')).code) ui.toast('无法打开 Windows 磁盘清理', 'warn');
});
for (const id of ['jk-clear', 'jk-recommend']) {
  $('#' + id).addEventListener('click', () => {
    for (const c of jk.cats) jkSelect(c, id === 'jk-recommend' && c.group === 'suggest');
    jkRender();
  });
}
$('#jk-scan').addEventListener('click', jkScan);
$('#jk-clean').addEventListener('click', jkClean);
jkRender();
