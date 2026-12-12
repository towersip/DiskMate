/* ============================================================
 * 空间分析（矩形树图 + 目录树）
 * ============================================================ */
const sp = { state: null, custom: null, root: null, mapNode: null, stack: [], rects: [], view: 'map' };
const SP_PALETTE = ['#6366F1', '#0EA5E9', '#10B981', '#F59E0B', '#EF4444', '#8B5CF6', '#EC4899', '#14B8A6', '#84CC16', '#F97316'];

/* 后台磁盘扫描。进度与取消均按任务 ID 隔离，允许体检、空间分析、查重同时进行。 */
function stopScan(state) {
  if (!state) return;
  state.stop = true;
  if (state.id) invoke('cancel_scan', { id: state.id }).catch(() => {});
}

async function runScan(kind, root, state = {}, min = 0) {
  const id = crypto.randomUUID();
  const previous = state.files || 0;
  let unlisten;
  try {
    if (state.onProgress) {
      unlisten = await listen('scan-progress', ({ payload }) => {
        if (payload.id !== id || state.id !== id) return;
        if (state.stop) return stopScan(state);
        state.files = previous + payload.files;
        state.onProgress(payload);
      });
    }
    if (state.stop) throw new Error('cancelled');
    state.id = id;
    const report = await invoke('scan_disk', { id, root, kind, min });
    state.files = previous + report.files;
    if (report.cancelled && kind !== 'large') throw new Error('cancelled');
    return report;
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    delete state.id;
    if (unlisten) await unlisten();
  }
}

async function dirSize(root, state) {
  return (await runScan('size', root, state)).bytes;
}

async function scanEmptyDirs(root, state) {
  return (await runScan('empty', root, state)).empty;
}

function scanSkipped(report) {
  return report.skipped ? `（跳过 ${report.skipped} 个链接或不可读取项）` : '';
}

// Rust 按父目录在前的顺序返回扁平数组，避免深目录 JSON 递归和重复传输完整路径。
function spaceTree(root, dirs) {
  const nodes = [];
  for (const dir of dirs) {
    const parent = nodes[dir.parent];
    const node = {
      name: parent ? dir.name : root,
      path: parent ? path.join(parent.path, dir.name) : root,
      size: dir.size, children: [],
    };
    nodes.push(node);
    if (parent) parent.children.push(node);
    if (dir.files) node.children.push({
      name: `〔本层 ${dir.files} 个文件〕`, path: node.path, size: dir.direct, children: [], leaf: true,
    });
  }
  for (const node of nodes) {
    if (node !== nodes[0] && node.children.length === 1 && node.children[0].leaf) node.children = [];
    else node.children.sort((a, b) => b.size - a.size);
  }
  return nodes[0];
}

/* --- squarified treemap --- */
function squarify(items, x, y, w, h, out) {
  let start = 0;
  while (start < items.length && w > 0.5 && h > 0.5) {
    const horiz = w >= h;
    const side = horiz ? h : w;
    let remaining = 0;
    for (let k = start; k < items.length; k++) remaining += items[k].size;
    if (remaining <= 0) break;
    const areaScale = w * h / remaining;
    let end = start, rowSum = 0, worst = Infinity;
    while (end < items.length) {
      const s = rowSum + items[end].size;
      const rowThick = (s * areaScale) / side;
      let w0 = 0;
      for (let k = start; k <= end; k++) {
        const len = (items[k].size * areaScale) / (rowThick || 1);
        const ar = Math.max((rowThick || 1) / (len || 1), (len || 1) / (rowThick || 1));
        if (ar > w0) w0 = ar;
      }
      if (w0 > worst && end > start) break;
      worst = w0; rowSum = s; end++;
    }
    const rowThick = (rowSum * areaScale) / side;
    let off = 0;
    for (let k = start; k < end; k++) {
      const len = (items[k].size * areaScale) / (rowThick || 1);
      if (horiz) out.push({ item: items[k], x, y: y + off, w: rowThick, h: len });
      else out.push({ item: items[k], x: x + off, y, w: len, h: rowThick });
      off += len;
    }
    if (horiz) { x += rowThick; w -= rowThick; } else { y += rowThick; h -= rowThick; }
    start = end;
  }
}

function spRenderMap() {
  const node = sp.mapNode;
  const canvas = $('#sp-canvas');
  const wrap = $('#sp-treemap-wrap');
  const dpr = window.devicePixelRatio || 1;
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (!W || !H) return;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const dark = document.documentElement.dataset.theme === 'dark';
  ctx.fillStyle = dark ? '#0F172A' : '#F1F5F9';
  ctx.fillRect(0, 0, W, H);
  sp.rects = [];
  if (!node || !node.children.length) {
    ctx.fillStyle = dark ? '#475569' : '#94A3B8';
    ctx.font = '14px "Microsoft YaHei UI"';
    ctx.textAlign = 'center';
    ctx.fillText(node ? '该目录没有子项' : '点击「开始扫描」生成矩形树图', W / 2, H / 2);
    spRenderCrumb();
    return;
  }

  // 取前 60 个子项，其余聚合
  let items = node.children.filter(c => c.size > 0).slice(0, 60);
  const restSize = node.children.slice(60).reduce((s, c) => s + c.size, 0);
  if (restSize > 0) items = [...items, { name: `〔其他 ${node.children.length - 60} 项〕`, path: node.path, size: restSize, children: [], leaf: true }];

  const rects = [];
  squarify(items, 2, 2, W - 4, H - 4, rects);
  rects.forEach((r, i) => {
    const color = SP_PALETTE[i % SP_PALETTE.length];
    ctx.fillStyle = color + (dark ? 'CC' : 'E6');
    ctx.fillRect(r.x + 1, r.y + 1, Math.max(0, r.w - 2), Math.max(0, r.h - 2));
    // 内嵌下一层
    const kids = (r.item.children || []).filter(c => c.size > 0).slice(0, 24);
    if (kids.length && r.w > 46 && r.h > 40) {
      const inner = [];
      squarify(kids, r.x + 4, r.y + 18, r.w - 8, r.h - 22, inner);
      ctx.fillStyle = dark ? 'rgba(255,255,255,.14)' : 'rgba(255,255,255,.35)';
      for (const k of inner) ctx.fillRect(k.x + 1, k.y + 1, Math.max(0, k.w - 2), Math.max(0, k.h - 2));
      for (const k of inner) sp.rects.push({ ...k, top: r.item });
    }
    sp.rects.push({ ...r, top: r.item, isTop: true });
    // 标签
    if (r.w > 58 && r.h > 20) {
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 11.5px "Microsoft YaHei UI"';
      ctx.textAlign = 'left';
      const label = r.item.name.length > Math.floor(r.w / 8) ? r.item.name.slice(0, Math.floor(r.w / 8)) + '…' : r.item.name;
      ctx.fillText(label, r.x + 6, r.y + 13, r.w - 10);
      if (r.h > 34) {
        ctx.font = '10.5px Consolas';
        ctx.fillStyle = 'rgba(255,255,255,.85)';
        ctx.fillText(fmt(r.item.size), r.x + 6, r.y + 27, r.w - 10);
      }
    }
  });
  spRenderCrumb();
}

function spRenderCrumb() {
  const parts = [...sp.stack, sp.mapNode].filter(Boolean);
  $('#sp-crumb').innerHTML = parts.length
    ? parts.map((n, i) => `<span data-i="${i}">${esc(n.name)}</span>${i < parts.length - 1 ? ' ›' : ` <b class="dim">${fmt(n.size)}</b>`}`).join(' ')
    : '';
  $('#sp-crumb').querySelectorAll('span').forEach(el =>
    el.addEventListener('click', () => {
      const i = +el.dataset.i;
      const parts2 = [...sp.stack, sp.mapNode];
      sp.mapNode = parts2[i];
      sp.stack = parts2.slice(0, i);
      spRenderMap();
    }));
}

function spHit(ev) {
  const rect = $('#sp-canvas').getBoundingClientRect();
  const x = ev.clientX - rect.left, y = ev.clientY - rect.top;
  // 优先命中内层
  let inner = null, top = null;
  for (const r of sp.rects) {
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
      if (r.isTop) top = r; else inner = r;
    }
  }
  return { inner, top };
}

$('#sp-canvas').addEventListener('click', ev => {
  const { top } = spHit(ev);
  if (!top) return;
  const node = top.item;
  if (node.children && node.children.length) {
    sp.stack.push(sp.mapNode);
    sp.mapNode = node;
    spRenderMap();
  } else {
    desktop.showInFolder(node.path);
  }
});
$('#sp-canvas').addEventListener('contextmenu', ev => {
  ev.preventDefault();
  if (sp.stack.length) { sp.mapNode = sp.stack.pop(); spRenderMap(); }
});
$('#sp-canvas').addEventListener('mousemove', ev => {
  const { inner, top } = spHit(ev);
  const t = inner || top;
  const tip = $('#sp-tip');
  if (!t) { tip.style.display = 'none'; return; }
  const n = t.item;
  tip.innerHTML = `<b>${esc(n.name)}</b> · ${fmt(n.size)}<br><span style="opacity:.7">${esc(n.path)}</span>`;
  tip.style.display = 'block';
  const wrap = $('#sp-treemap-wrap').getBoundingClientRect();
  let lx = ev.clientX - wrap.left + 14, ly = ev.clientY - wrap.top + 14;
  if (lx + 320 > wrap.width) lx = Math.max(0, wrap.width - 330);
  if (ly + 60 > wrap.height) ly -= 74;
  tip.style.left = lx + 'px'; tip.style.top = ly + 'px';
});
$('#sp-canvas').addEventListener('mouseleave', () => $('#sp-tip').style.display = 'none');
window.addEventListener('resize', () => { if (sp.view === 'map' && sp.root) spRenderMap(); });

/* --- 目录树视图 --- */
function spNodeEl(node, parentSize) {
  const wrap = document.createElement('div');
  const pct = parentSize > 0 ? node.size * 100 / parentSize : 100;
  const row = document.createElement('div');
  row.className = 'tree-row';
  row.innerHTML = `
    <span class="tree-toggle">${node.children.length ? '▶' : ''}</span>
    <span class="tree-size">${fmt(node.size)}</span>
    <span class="tree-bar-wrap"><span class="tree-bar" style="width:${Math.max(2, pct * 0.9)}%"></span></span>
    <span>${esc(node.name)}</span>
    <span class="tree-pct">${pct.toFixed(1)}%</span>`;
  const childBox = document.createElement('div');
  childBox.className = 'tree-children';
  let rendered = false;
  row.addEventListener('click', () => {
    if (!node.children.length) return;
    if (!rendered) { rendered = true; for (const c of node.children) childBox.appendChild(spNodeEl(c, node.size)); }
    const open = childBox.classList.toggle('open');
    row.querySelector('.tree-toggle').textContent = open ? '▼' : '▶';
  });
  row.addEventListener('dblclick', () => desktop.openPath(node.path));
  wrap.appendChild(row); wrap.appendChild(childBox);
  return wrap;
}

function spSetView(v) {
  sp.view = v;
  $('#sp-view-map').classList.toggle('on', v === 'map');
  $('#sp-view-tree').classList.toggle('on', v === 'tree');
  $('#sp-canvas').style.display = v === 'map' ? 'block' : 'none';
  $('#sp-tree').style.display = v === 'tree' ? 'block' : 'none';
  $('#sp-crumb').style.display = v === 'map' ? 'flex' : 'none';
  if (v === 'map' && sp.root) spRenderMap();
}

async function spScan() {
  const target = sp.custom || $('#sp-drive').value;
  if (!target) return ui.toast('请选择磁盘或目录', 'warn');
  $('#sp-path').textContent = '正在扫描：' + target;
  $('#sp-scan').disabled = true; $('#sp-stop').disabled = false;
  $('#sp-status').textContent = '正在读取目录…';
  sp.state = { onProgress: ({ files }) => {
    $('#sp-status').textContent = `已扫描 ${files.toLocaleString()} 个文件…`;
  }};
  try {
    const report = await runScan('tree', target, sp.state);
    const root = spaceTree(target, report.dirs);
    sp.root = root; sp.mapNode = root; sp.stack = [];
    const el = spNodeEl(root, root.size);
    $('#sp-tree').replaceChildren(el);
    el.querySelector('.tree-row').click();
    spRenderMap();
    $('#sp-status').textContent = `扫描完成：${target} 共 ${fmt(root.size)}（${report.files.toLocaleString()} 个文件）` + scanSkipped(report);
  } catch (e) {
    $('#sp-status').textContent = e.message === 'cancelled' ? '扫描已停止。' : '扫描出错：' + e.message;
  } finally {
    $('#sp-path').textContent = sp.custom ? '目标：' + sp.custom : '';
    $('#sp-scan').disabled = false; $('#sp-stop').disabled = true;
  }
}

$('#sp-browse').addEventListener('click', async () => {
  const p = await desktop.pickFolder('选择要分析的目录');
  if (p) { sp.custom = p; $('#sp-drive').selectedIndex = -1; $('#sp-path').textContent = '目标：' + p; }
});
$('#sp-drive').addEventListener('change', () => { sp.custom = null; $('#sp-path').textContent = ''; });
$('#sp-scan').addEventListener('click', spScan);
$('#sp-stop').addEventListener('click', () => stopScan(sp.state));
$('#sp-view-map').addEventListener('click', () => spSetView('map'));
$('#sp-view-tree').addEventListener('click', () => spSetView('tree'));

/* ============================================================
 * 大文件查找
 * ============================================================ */
const bf = { items: [], state: null, custom: null };

async function bfScan() {
  const target = bf.custom || $('#bf-drive').value;
  if (!target) return ui.toast('请选择磁盘或目录', 'warn');
  const min = +$('#bf-min').value;
  bf.items = [];
  $('#bf-table tbody').innerHTML = '';
  $('#bf-all').checked = false;
  $('#bf-all').indeterminate = false;
  $('#bf-all').disabled = true;
  $('#bf-scan').disabled = true; $('#bf-stop').disabled = false; $('#bf-del').disabled = true;
  $('#bf-status').textContent = '正在扫描：' + target;
  bf.state = { onProgress: ({ files, matched }) => {
    $('#bf-status').textContent = `已扫描 ${files.toLocaleString()} 个文件，找到 ${matched} 个大文件…`;
  }};
  try {
    const report = await runScan('large', target, bf.state, min);
    bf.items = report.large;
    bfRender();
    $('#bf-status').textContent = (report.cancelled ? '扫描已停止：' : '扫描完成：') +
      `${target} 找到 ${report.matched} 个不小于 ${fmt(min)} 的文件（共扫描 ${report.files.toLocaleString()} 个文件）` +
      (report.matched > 500 ? '，仅显示最大的 500 个' : '') + scanSkipped(report);
  } catch (e) {
    $('#bf-status').textContent = e.message === 'cancelled' ? '扫描已停止。' : '扫描出错：' + e.message;
  } finally {
    $('#bf-scan').disabled = false; $('#bf-stop').disabled = true;
    bfSelection();
  }
}

function bfSelection() {
  const bulk = bf.items.filter(f => !f.protected && !f.installer);
  $('#bf-all').disabled = !bulk.length;
  $('#bf-all').checked = !!bulk.length && bulk.every(f => f.checked);
  $('#bf-all').indeterminate = !$('#bf-all').checked && bulk.some(f => f.checked);
  $('#bf-del').disabled = !bf.items.some(f => f.checked && !f.protected);
}

function bfRender() {
  $('#bf-table tbody').innerHTML = bf.items.map((f, i) => `
    <tr data-idx="${i}">
      <td><input type="checkbox" data-idx="${i}" ${f.protected ? 'disabled' : ''} ${f.checked ? 'checked' : ''}></td>
      <td class="num">${fmt(f.size)}</td>
      <td title="${esc(path.basename(f.p))}">${esc(path.basename(f.p))}
        ${f.protected ? '<br><small>修复缓存 · 建议保留</small>' : f.installer ? '<br><small>疑似安装包 · 需核对</small>' : ''}</td>
      <td class="dim" title="${esc(path.dirname(f.p))}">${esc(path.dirname(f.p))}</td>
      <td class="dim">${new Date(f.mtime).toLocaleDateString('zh-CN')}</td>
      <td><button class="mini-btn" data-open="${i}">位置</button></td>
    </tr>`).join('') || '<tr><td colspan="6"><div class="empty-state"><span class="es-ico">📂</span>未找到符合条件的大文件</div></td></tr>';
  const tb = $('#bf-table tbody');
  tb.querySelectorAll('input').forEach(cb =>
    cb.addEventListener('change', () => {
      bf.items[cb.dataset.idx].checked = cb.checked;
      bfSelection();
    }));
  tb.querySelectorAll('[data-open]').forEach(b =>
    b.addEventListener('click', () => desktop.showInFolder(bf.items[b.dataset.open].p)));
}

async function bfDelete() {
  const picked = bf.items.filter(f => f.checked && !f.protected);
  if (!picked.length) return ui.toast('请先勾选要删除的文件', 'warn');
  const total = picked.reduce((s, f) => s + f.size, 0);
  const tip = picked.some(f => f.installer) ? '<br>包含疑似安装包，请确认安装已完成且无需保留离线副本。' : '';
  if (!await ui.confirm('删除到回收站', `将把 <b>${picked.length}</b> 个文件（共 <b>${fmt(total)}</b>）移入回收站。${tip}`, { okText: '删除', danger: true })) return;
  ui.busy(true, '正在移入回收站…');
  try {
    const { ok, fail, removed } = await recycleFiles(picked.map(f => f.p));
    const gone = new Set(removed);
    const size = picked.filter(f => gone.has(f.p)).reduce((s, f) => s + f.size, 0);
    bf.items = bf.items.filter(f => !gone.has(f.p));
    bfSelection();
    bfRender();
    ui.toast(`已移入回收站 ${ok} 个文件，共 ${fmt(size)}` + (fail ? `（${fail} 个失败，可能被占用）` : ''), fail ? 'warn' : 'success', 5000);
  } catch (e) {
    ui.toast('移入回收站失败：' + esc(e), 'error');
  } finally {
    ui.busy(false);
  }
}

$('#bf-browse').addEventListener('click', async () => {
  const p = await desktop.pickFolder('选择要扫描的目录');
  if (p) { bf.custom = p; $('#bf-drive').selectedIndex = -1; $('#bf-status').textContent = '目标：' + p; }
});
$('#bf-drive').addEventListener('change', () => { bf.custom = null; $('#bf-status').textContent = ''; });
$('#bf-scan').addEventListener('click', bfScan);
$('#bf-stop').addEventListener('click', () => stopScan(bf.state));
$('#bf-del').addEventListener('click', bfDelete);
$('#bf-all').addEventListener('change', () => {
  const on = $('#bf-all').checked;
  bf.items.forEach(f => { if (!on || (!f.protected && !f.installer)) f.checked = on; });
  bfSelection();
  bfRender();
});

/* ============================================================
 * 重复文件
 * ============================================================ */
const dp = { groups: [], state: null };

async function dpScan() {
  const dir = $('#dp-dir').value;
  if (!dir) return ui.toast('请先选择要扫描的目录', 'warn');
  dp.groups = [];
  $('#dp-list').innerHTML = '';
  $('#dp-scan').disabled = true; $('#dp-stop').disabled = false; $('#dp-del').disabled = true;
  $('#dp-status').textContent = '正在读取目录…';
  dp.state = { onProgress: ({ files, checked, total }) => {
    $('#dp-status').textContent = total
      ? `正在比对内容 ${checked}/${total}…`
      : `已扫描 ${files.toLocaleString()} 个文件…`;
  }};
  try {
    const report = await runScan('duplicates', dir, dp.state, +$('#dp-min').value);
    dp.groups = report.groups.map(g => ({ size: g.size, files: g.paths.map(p => ({ p, checked: false })) }));
    dpRender();
    $('#dp-status').textContent = (report.matched
      ? `找到 ${report.matched} 组疑似重复文件，预计可清理 ${fmt(report.wasted)}${report.matched > 200 ? '（仅显示前 200 组）' : ''}`
      : '未发现重复文件。') + scanSkipped(report);
    $('#dp-del').disabled = !dp.groups.length;
  } catch (e) {
    $('#dp-status').textContent = e.message === 'cancelled' ? '扫描已停止。' : '扫描出错：' + e.message;
  } finally {
    $('#dp-scan').disabled = false; $('#dp-stop').disabled = true;
  }
}

function dpRender() {
  $('#dp-list').innerHTML = dp.groups.map((g, gi) => `
    <div class="dp-group">
      <div class="dp-group-head">${fmt(g.size)} × ${g.files.length} 个 <span class="tag orange">预计可清理 ${fmt(g.size * (g.files.length - 1))}</span></div>
      ${g.files.map((f, fi) => `
        <div class="dp-file">
          <input type="checkbox" data-g="${gi}" data-f="${fi}" ${f.checked ? 'checked' : ''}>
          <span class="path dim" title="${esc(f.p)}">${esc(f.p)}</span>
          <button class="mini-btn" data-og="${gi}" data-of="${fi}">位置</button>
        </div>`).join('')}
    </div>`).join('');
  const box = $('#dp-list');
  box.querySelectorAll('input').forEach(cb =>
    cb.addEventListener('change', () => dp.groups[cb.dataset.g].files[cb.dataset.f].checked = cb.checked));
  box.querySelectorAll('[data-og]').forEach(b =>
    b.addEventListener('click', () => desktop.showInFolder(dp.groups[b.dataset.og].files[b.dataset.of].p)));
}

async function dpDelete() {
  const picked = [];
  for (const g of dp.groups) for (const f of g.files) if (f.checked) picked.push({ f, g });
  if (!picked.length) return ui.toast('请先勾选要删除的文件（或点「智能勾选」）', 'warn');
  // 防呆：不允许把某组的全部文件都删掉
  for (const g of dp.groups)
    if (g.files.length && g.files.every(f => f.checked))
      return ui.toast('有分组的全部文件都被勾选了——每组至少要保留一个', 'error', 5000);
  const total = picked.reduce((s, x) => s + x.g.size, 0);
  if (!await ui.confirm('删除重复文件', `将把 <b>${picked.length}</b> 个重复文件（共 <b>${fmt(total)}</b>）移入回收站，每组保留未勾选的文件。<br><span class="dim">删除前会对每个文件与保留文件做逐字节校验，确保内容完全一致。</span>`, { okText: '删除', danger: true })) return;
  ui.busy(true, '正在逐字节校验内容…');
  // 大小和首尾采样只能筛选候选项，移入回收站前必须与保留副本逐字节核对。
  const removed = new Set();
  let skipped = 0, failed = 0;
  try {
    const pairs = picked.map(({ g, f }) => [g.files.find(file => !file.checked).p, f.p, g.size]);
    for (let i = 0; i < pairs.length; i += 32) {
      ui.busy(true, `正在逐字节校验内容… ${i}/${pairs.length}`);
      const batch = pairs.slice(i, i + 32);
      const safe = await invoke('verify_duplicates', { pairs: batch });
      skipped += batch.length - safe.length;
      if (!safe.length) continue;
      ui.busy(true, '正在移入回收站…');
      const result = await recycleFiles(safe);
      for (const p of result.removed) removed.add(p);
      failed += result.fail;
    }
    const size = picked.reduce((s, x) => s + (removed.has(x.f.p) ? x.g.size : 0), 0);
    ui.toast(`已移入回收站 ${removed.size} 个重复文件，共 ${fmt(size)}` +
      (skipped ? `<br><span class="dim">${skipped} 个文件未通过校验，已跳过</span>` : '') +
      (failed ? `（${failed} 个失败）` : ''), failed || skipped ? 'warn' : 'success', 5500);
  } catch (e) {
    ui.toast('处理重复文件失败：' + esc(e), 'error');
  } finally {
    ui.busy(false);
    for (const g of dp.groups) g.files = g.files.filter(f => !removed.has(f.p));
    dp.groups = dp.groups.filter(g => g.files.length > 1);
    $('#dp-del').disabled = !dp.groups.length;
    dpRender();
  }
}

$('#dp-browse').addEventListener('click', async () => {
  const p = await desktop.pickFolder('选择要查重的目录');
  if (p) $('#dp-dir').value = p;
});
$('#dp-scan').addEventListener('click', dpScan);
$('#dp-stop').addEventListener('click', () => stopScan(dp.state));
$('#dp-auto').addEventListener('click', () => {
  for (const g of dp.groups) g.files.forEach((f, i) => f.checked = i > 0);
  dpRender();
  ui.toast('已自动勾选每组除第一个以外的文件', 'info');
});
$('#dp-del').addEventListener('click', dpDelete);
