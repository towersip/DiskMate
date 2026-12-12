// Only the Rust updater can install packages. The GitHub API fallback reads a tag only.
(async () => {
  const repo = 'towersip/DiskMate';
  const homepage = `https://github.com/${repo}`;
  const status = $('#upd-status'), check = $('#upd-check'), open = $('#upd-open');
  const skip = $('#upd-skip'), badge = $('#upd-badge'), auto = $('#upd-auto');
  const current = await window.__TAURI__.app.getVersion();
  $('#ver-tag').textContent = `v${current}`;
  status.textContent = `当前版本 v${current}`;

  function setAvailable(show) {
    for (const el of [open, skip, badge]) el.style.display = show ? '' : 'none';
  }

  async function checkReleaseTag() {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      signal: AbortSignal.timeout(15000),
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
    const release = await response.json();
    const match = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name);
    if (!match || release.prerelease || release.draft) throw new Error('无正式版标签');
    const latest = match[1].split('.').map(Number);
    const installed = current.split('.').map(Number);
    const first = latest.findIndex((part, i) => part !== installed[i]);
    return first >= 0 && latest[first] > installed[first] ? match[1] : null;
  }

  async function install(version) {
    const accepted = await ui.confirm('安装 DiskMate 更新',
      `将下载 v${esc(version)} 并校验签名。验证通过后会关闭程序、安装更新并重新启动，请先完成正在进行的任务。`,
      { okText: '下载并安装' });
    if (!accepted) return;
    check.disabled = open.disabled = skip.disabled = true;
    ui.busy(true, '正在获取签名更新…');
    let stop;
    try {
      stop = await listen('update-progress', ({ payload }) => {
        if (!payload) return ui.busy(true, '正在验证签名并启动安装程序…');
        const [received, total] = payload;
        const progress = total ? `${Math.floor(received / total * 100)}%（${fmt(received)} / ${fmt(total)}）` : fmt(received);
        ui.busy(true, '正在下载更新… ' + progress);
      });
      await invoke('install_update', { version });
    } catch (error) {
      status.textContent = '更新未安装，请重新检查更新';
      ui.alert('更新未安装', esc(error?.message || error));
    } finally {
      ui.busy(false);
      check.disabled = open.disabled = skip.disabled = false;
      if (stop) await stop();
    }
  }

  async function refresh(manual) {
    if (check.disabled || (!manual && !auto.checked)) return;
    check.disabled = true;
    setAvailable(false);
    status.textContent = '正在检查更新…';
    try {
      let latest, signed = true;
      try {
        latest = await invoke('check_update');
      } catch {
        signed = false;
        latest = await checkReleaseTag();
      }
      if (!latest) {
        status.textContent = `已是最新版本 v${current}`;
        if (manual) ui.toast('已是最新版本', 'success');
        return;
      }
      const hide = () => {
        setAvailable(false);
        status.textContent = `当前版本 v${current}，已跳过 v${latest}`;
      };
      if (!manual && loadConfig().skipVersion === latest) return hide();
      if (!manual && !auto.checked) {
        status.textContent = `当前版本 v${current}`;
        return;
      }
      status.textContent = `v${current} → v${latest}` + (signed ? '' : '（仅支持手动下载）');
      open.textContent = signed ? '下载并安装' : '前往发布页';
      open.onclick = signed ? () => install(latest)
        : () => desktop.openExternal(`${homepage}/releases/latest`);
      skip.onclick = () => {
        saveConfig({ ...loadConfig(), skipVersion: latest });
        hide();
      };
      setAvailable(true);
      if (!manual) ui.toast(`DiskMate v${esc(latest)} 已发布，前往设置查看更新`, 'info', 5000);
    } catch {
      status.textContent = `当前版本 v${current}（无法获取最新版本）`;
      if (manual) ui.toast('检查失败，请检查网络连接或前往项目主页查看发布记录', 'warn', 5000);
    } finally {
      check.disabled = false;
    }
  }

  auto.checked = loadConfig().autoUpdate !== false;
  auto.addEventListener('change', () => saveConfig({ ...loadConfig(), autoUpdate: auto.checked }));
  $('#open-repo').addEventListener('click', () => desktop.openExternal(homepage));
  const startup = setTimeout(() => refresh(false), 3000);
  check.addEventListener('click', () => {
    clearTimeout(startup);
    return refresh(true);
  });
})();
