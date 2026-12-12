/* DiskMate — UI 组件（toast / modal / busy / 主题 / 导航 / 窗口控制） */

const ui = {
  toast(msg, type = 'info', ms = 3200) {
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    el.innerHTML = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, ms - 300);
    setTimeout(() => el.remove(), ms);
  },

  _modalResolve: null,
  _focusBeforeModal: null,
  confirm(title, bodyHtml, { okText = '确定', danger = false, showCancel = true } = {}) {
    return new Promise(resolve => {
      // 若已有未决弹窗，先以 false 结算，避免其 await 永久挂起
      if (ui._modalResolve) { ui._modalResolve(false); ui._modalResolve = null; }
      ui._modalResolve = resolve;
      $('#modal-title').textContent = title;
      $('#modal-body').innerHTML = bodyHtml;
      const ok = $('#modal-ok');
      ok.textContent = okText;
      ok.className = danger ? 'red' : '';
      $('#modal-cancel').style.display = showCancel ? '' : 'none';
      $('#modal-mask').classList.add('show');
      $('#modal-mask').setAttribute('aria-hidden', 'false');
      ui._focusBeforeModal = document.activeElement;
      requestAnimationFrame(() => {
        if (ui._modalResolve === resolve) (danger && showCancel ? $('#modal-cancel') : ok).focus();
      });
    });
  },
  alert(title, bodyHtml) { return ui.confirm(title, bodyHtml, { showCancel: false }); },
  _closeModal(v) {
    $('#modal-mask').classList.remove('show');
    $('#modal-mask').setAttribute('aria-hidden', 'true');
    if (ui._modalResolve) { ui._modalResolve(v); ui._modalResolve = null; }
    if (ui._focusBeforeModal && typeof ui._focusBeforeModal.focus === 'function') ui._focusBeforeModal.focus();
    ui._focusBeforeModal = null;
  },

  busy(show, text) {
    $('#busy-mask').classList.toggle('show', !!show);
    $('#busy-mask').setAttribute('aria-hidden', show ? 'false' : 'true');
    if (text) $('#busy-text').textContent = text;
  },

  setTheme(dark) {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    const cfg = loadConfig(); cfg.dark = dark; saveConfig(cfg);
    window.dispatchEvent(new Event('theme-change'));
  },

  go(page) {
    const target = $('#page-' + page);
    if (!target) return false;
    $$('.nav-item').forEach(i => i.classList.toggle('active', i.dataset.page === page));
    $$('.nav-item').forEach(i => i.toggleAttribute('aria-current', i.dataset.page === page));
    $$('.page').forEach(p => p.classList.remove('active'));
    target.classList.add('active');
    target.scrollTop = 0;
    // 手风琴：展开当前项所在分组，收起其它分组
    const act = document.querySelector('.nav-item.active');
    const grp = act ? act.closest('.nav-group') : null;
    $$('.nav-group').forEach(g => {
      const collapsed = g !== grp;
      g.classList.toggle('collapsed', collapsed);
      const head = g.querySelector('.nav-group-head');
      if (head) head.setAttribute('aria-expanded', String(!collapsed));
    });
    window.dispatchEvent(new CustomEvent('page-show', { detail: page }));
    return true;
  },
};

function bindActivation(el, onActivate) {
  if (!el) return;
  if (!el.hasAttribute('role')) el.setAttribute('role', 'button');
  if (!el.hasAttribute('tabindex')) el.tabIndex = 0;
  el.addEventListener('click', onActivate);
  el.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onActivate(e);
  });
}
ui.bindActivation = bindActivation;

// 分组标题点击折叠/展开（手风琴，一次只开一个）
$$('.nav-group-head').forEach(h =>
  bindActivation(h, () => {
    const g = h.parentElement;
    const willOpen = g.classList.contains('collapsed');
    $$('.nav-group').forEach(x => {
      const collapsed = !(willOpen && x === g);
      x.classList.toggle('collapsed', collapsed);
      const head = x.querySelector('.nav-group-head');
      if (head) head.setAttribute('aria-expanded', String(!collapsed));
    });
  }));
// 初始全部折叠（首页无分组）
$$('.nav-group').forEach(g => {
  g.classList.add('collapsed');
  g.querySelector('.nav-group-head')?.setAttribute('aria-expanded', 'false');
});

$('#modal-ok').addEventListener('click', () => ui._closeModal(true));
$('#modal-cancel').addEventListener('click', () => ui._closeModal(false));
$('#modal-mask').addEventListener('click', e => { if (e.target.id === 'modal-mask') ui._closeModal(false); });
document.addEventListener('keydown', e => {
  if (!$('#modal-mask').classList.contains('show')) return;
  if (e.key === 'Escape') { e.preventDefault(); ui._closeModal(false); }
  else if (e.key === 'Enter' && e.target.id === 'modal-ok') { e.preventDefault(); ui._closeModal(true); }
  else if (e.key === 'Tab') {
    const focusable = [$('#modal-cancel'), $('#modal-ok')].filter(el => el && getComputedStyle(el).display !== 'none');
    if (!focusable.length) return;
    const index = focusable.indexOf(document.activeElement);
    const next = e.shiftKey
      ? focusable[(index <= 0 ? focusable.length : index) - 1]
      : focusable[(index + 1) % focusable.length];
    e.preventDefault(); next.focus();
  }
});

$$('.nav-item').forEach(item =>
  bindActivation(item, () => ui.go(item.dataset.page)));
$('.nav-item.active')?.setAttribute('aria-current', 'true');

bindActivation($('#ver-tag'), () => {
  ui.go('settings');
  $('#upd-check').scrollIntoView({ block: 'center' });
  $('#upd-check').click();
});

/* 窗口控制 */
const appWindow = window.__TAURI__.window.getCurrentWindow();
bindActivation($('#tb-min'), () => appWindow.minimize());
bindActivation($('#tb-max'), () => appWindow.toggleMaximize());
bindActivation($('#tb-close'), async () => { await writing; await appWindow.close(); });
appWindow.onResized(async () => {
  $('#tb-max').innerHTML = await appWindow.isMaximized() ? '&#xE923;' : '&#xE922;';
});
if (system.debug) {
  $('#open-devtools').addEventListener('click', () => invoke('toggle_devtools'));
} else {
  $('#open-devtools').closest('.set-row').style.display = 'none';
}
window.addEventListener('unhandledrejection', event => {
  ui.busy(false);
  ui.toast('操作失败：' + esc(event.reason?.message || event.reason), 'error', 5000);
});

/* 主题初始化 */
(() => {
  const cfg = loadConfig();
  // v3 一次性迁移：把旧版本记住的深色重置为新版默认的浅色（驾驶舱风格）
  if (!cfg.v3themed) { cfg.dark = false; cfg.v3themed = true; saveConfig(cfg); }
  const dark = cfg.dark === true;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const sw = $('#set-dark');
  if (sw) { sw.checked = dark; sw.addEventListener('change', () => ui.setTheme(sw.checked)); }
})();

/* 管理员标识 */
(async () => {
  const admin = system.admin;
  const badge = $('#admin-badge');
  if (!admin) { badge.textContent = '普通权限'; badge.classList.add('noadmin'); }
})();

/* ---------- 按钮涟漪特效 ---------- */
document.addEventListener('click', e => {
  const btn = e.target.closest('button:not(.gray)');
  if (!btn) return;
  const r = btn.getBoundingClientRect();
  const d = Math.max(r.width, r.height);
  const el = document.createElement('span');
  el.className = 'ripple';
  el.style.width = el.style.height = d + 'px';
  el.style.left = (e.clientX - r.left - d / 2) + 'px';
  el.style.top = (e.clientY - r.top - d / 2) + 'px';
  btn.appendChild(el);
  setTimeout(() => el.remove(), 600);
});

/* ---------- 工具卡片光标跟随光晕 ---------- */
document.addEventListener('mousemove', e => {
  const card = e.target.closest('.tool-card');
  if (!card) return;
  const r = card.getBoundingClientRect();
  card.style.setProperty('--mx', (e.clientX - r.left) + 'px');
  card.style.setProperty('--my', (e.clientY - r.top) + 'px');
});

/* ---------- 数字滚动动画 ---------- */
ui.countUp = (el, to, { dur = 900, suffix = '', decimals = 0 } = {}) => {
  if (!el) return;
  const from = 0, start = performance.now();
  const step = now => {
    const t = Math.min(1, (now - start) / dur);
    const e = 1 - Math.pow(1 - t, 3); // easeOutCubic
    el.textContent = (from + (to - from) * e).toFixed(decimals) + suffix;
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
};

/* ---------- 卡片入场错位 ---------- */
ui.stagger = container => {
  const cards = (container || document).querySelectorAll('.stat-card, .card, .hw-card, .tool-card');
  cards.forEach((c, i) => {
    c.style.setProperty('--i', Math.min(i, 6));
    c.classList.remove('stagger-in'); void c.offsetWidth; c.classList.add('stagger-in');
  });
};

/* 首页快捷操作 */
document.querySelectorAll('.quick-btn[data-go]').forEach(b =>
  bindActivation(b, () => ui.go(b.dataset.go)));

/* 表格单选辅助 */
function bindRowSelect(tbody, onSelect) {
  tbody.addEventListener('click', ev => {
    if (ev.target.closest('button') || ev.target.type === 'checkbox') return;
    const tr = ev.target.closest('tr');
    if (!tr || tr.dataset.idx == null) return;
    tbody.querySelectorAll('tr').forEach(r => r.classList.remove('selected'));
    tr.classList.add('selected');
    onSelect(Number(tr.dataset.idx));
  });
}
