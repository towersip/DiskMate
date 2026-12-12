/* Windows, Node.js 22+. Test only the debug application using a fresh WebView2 profile. */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { version } = require('../package.json');

const projectRoot = path.resolve(__dirname, '..');
const exe = path.join(projectRoot, 'src-tauri', 'target', 'debug', 'diskmate.exe');
const host = '127.0.0.1';

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, host, resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitFor(description, probe, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function waitForTarget(child, port) {
  return waitFor('the DiskMate WebView2 debug target', async () => {
    if (child.exitCode !== null || child.signalCode) throw new Error(`DiskMate exited on startup (${child.exitCode})`);
    let targets;
    try {
      targets = await fetch(`http://${host}:${port}/json/list`, {
        signal: AbortSignal.timeout(800), redirect: 'error',
      }).then(r => r.json());
    } catch { return false; }
    const target = targets.find(t => t.type === 'page' && t.title.includes('DiskMate') &&
      /^https?:\/\/tauri\.localhost\//.test(t.url));
    if (!target) return false;
    const url = new URL(target.webSocketDebuggerUrl);
    if (url.protocol !== 'ws:' || ![host, 'localhost'].includes(url.hostname) || url.port !== String(port)) {
      throw new Error('Unexpected WebView2 debugger endpoint');
    }
    url.hostname = host;
    return url;
  }, 30000);
}

function connect(url) {
  const socket = new WebSocket(url);
  let sequence = 0;
  const pending = new Map();
  const errors = [];

  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || 'Runtime exception');
    }
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      errors.push(message.params.entry.text);
    }
  };

  const opened = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebView2 connection timed out')), 5000);
    socket.onopen = () => { clearTimeout(timer); resolve(); };
    socket.onerror = () => { clearTimeout(timer); reject(new Error('WebView2 connection failed')); };
  });
  socket.onclose = () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('WebView2 connection closed'));
    }
    pending.clear();
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    if (socket.readyState !== WebSocket.OPEN) return reject(new Error('WebView2 connection closed'));
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`WebView2 timed out on ${method}`));
    }, 10000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Runtime evaluation failed');
    return result.result.value;
  };
  return { socket, opened, send, evaluate, errors };
}

async function runAudit(cdp, dataDir, fixture) {
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  const loaded = await waitFor('DiskMate startup and version', async () => {
    const state = await cdp.evaluate(`(() => {
      if (!document.body || document.body.inert) return null;
      const tag = document.getElementById('ver-tag');
      if (!tag) throw new Error(document.body.textContent.slice(0, 500));
      if (tag.textContent === '…') return null;
      return { version: tag.textContent, debug: system.debug, dir: DM_DIR,
        autoUpdate: document.getElementById('upd-auto').checked };
    })()`);
    if (cdp.errors.length) throw new Error(cdp.errors.join('\n'));
    return state;
  }, 20000);
  if (!loaded.debug || loaded.autoUpdate || loaded.dir !== dataDir) {
    throw new Error('Expected isolated debug application with automatic updates disabled');
  }
  if (loaded.version !== `v${version}`) throw new Error(`Version mismatch: ${loaded.version}, expected v${version}`);

  const base = await cdp.evaluate(`(()=>{
    const ids=[...document.querySelectorAll('[id]')].map(e=>e.id);
    return {
      duplicateIds:[...new Set(ids.filter((id,index)=>ids.indexOf(id)!==index))],
      pageCount:document.querySelectorAll('.page').length,
      navCount:document.querySelectorAll('.nav-item').length,
      unnamedButtons:[...document.querySelectorAll('button,[role=button]')]
        .filter(e=>!(e.getAttribute('aria-label')||e.textContent.trim())).length
    };
  })()`);

  const failures = [];
  if (base.duplicateIds.length) failures.push(`Duplicate ids: ${base.duplicateIds.join(', ')}`);
  if (base.pageCount !== 21 || base.navCount !== 21) failures.push(`Expected 21 pages/nav items, got ${base.pageCount}/${base.navCount}`);
  if (base.unnamedButtons) failures.push(`${base.unnamedButtons} controls have no accessible name`);

  const pages = await cdp.evaluate(`[...document.querySelectorAll('.page')].map(e=>e.id.replace('page-',''))`);
  for (const [width, height] of [[1200, 800], [980, 640]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    if (!await cdp.evaluate(`innerWidth === ${width} && innerHeight === ${height}`)) {
      failures.push(`Viewport override did not apply: ${width}x${height}`);
    }
    for (const page of pages) {
      await cdp.evaluate(`[...document.querySelectorAll('.nav-item')].find(e=>e.dataset.page===${JSON.stringify(page)}).click()`);
      await sleep(50);
      const layout = await cdp.evaluate(`(()=>{
        const active=document.querySelector('.page.active');
        const style=getComputedStyle(active);
        return {
          page:active.id.slice(5), nav:document.querySelector('.nav-item.active')?.dataset.page,
          activePages:document.querySelectorAll('.page.active').length,
          activeNav:document.querySelectorAll('.nav-item.active').length,
          documentOverflowX:document.documentElement.scrollWidth-document.documentElement.clientWidth,
          clippedByHiddenOverflow:active.scrollHeight>active.clientHeight+1&&style.overflowY==='hidden'
        };
      })()`);
      if (layout.page !== page || layout.nav !== page || layout.activePages !== 1 || layout.activeNav !== 1 || layout.documentOverflowX || layout.clippedByHiddenOverflow) {
        failures.push(`${width}x${height} ${page}: ${JSON.stringify(layout)}`);
      }
    }
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');

  // Exercise real Tauri IPC only on our own tiny temporary fixture. No cleanup commands.
  const scanned = await cdp.evaluate(`(async()=>{
    ui.go('space');
    sp.custom = ${JSON.stringify(fixture)};
    await spScan();
    ui.go('dupe');
    document.getElementById('dp-dir').value = ${JSON.stringify(fixture)};
    await dpScan();
    const [a, b] = dp.groups[0]?.files || [];
    const verified = a && b && await invoke('verify_duplicates', { pairs: [[a.p, b.p, dp.groups[0].size]] });
    return { bytes: sp.root?.size, groups: dp.groups.length, verified: verified?.length };
  })()`);
  if (scanned.bytes !== 2 * 1024 * 1024 || scanned.groups !== 1 || scanned.verified !== 1) {
    failures.push(`Native scan failed: ${JSON.stringify(scanned)}`);
  }

  const behavior = await cdp.evaluate(`(async()=>{
    ui.go('network');await new Promise(r=>setTimeout(r,30));const networkStarted=!!nw.timer;
    ui.go('home');const networkStopped=!nw.timer;
    ui.confirm('Smoke test','Keyboard focus');await new Promise(r=>requestAnimationFrame(r));
    const modalShown=document.querySelector('#modal-mask').getAttribute('aria-hidden')==='false';
    const modalFocus=document.activeElement.id;
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true}));
    const modalTabFocus=document.activeElement.id;
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',shiftKey:true,bubbles:true}));
    const modalShiftTabFocus=document.activeElement.id;
    ui._closeModal(false);
    return {networkStarted,networkStopped,modalShown,modalFocus,modalTabFocus,modalShiftTabFocus,invalidPageRejected:ui.go('__missing__')===false};
  })()`);
  if (!behavior.networkStarted || !behavior.networkStopped) failures.push('Network polling lifecycle failed');
  if (!behavior.modalShown || behavior.modalFocus !== 'modal-ok') failures.push(`Modal focus failed: ${JSON.stringify(behavior)}`);
  if (behavior.modalTabFocus !== 'modal-cancel' || behavior.modalShiftTabFocus !== 'modal-ok') failures.push(`Modal focus trap failed: ${JSON.stringify(behavior)}`);
  if (!behavior.invalidPageRejected) failures.push('Invalid page navigation was not rejected');

  const original = await cdp.evaluate('appWindow.isMaximized()');
  for (const target of [!original, original]) {
    await cdp.evaluate("document.getElementById('tb-max').click()");
    await waitFor('window maximize/restore', async () => await cdp.evaluate('appWindow.isMaximized()') === target);
  }
  await cdp.evaluate("document.getElementById('tb-min').click()");
  await waitFor('window minimize', () => cdp.evaluate('appWindow.isMinimized()'));
  failures.push(...[...new Set(cdp.errors)]);
  return { base, behavior, failures };
}

async function main() {
  if (process.platform !== 'win32' || typeof WebSocket !== 'function') {
    throw new Error('UI smoke test requires Windows with Node.js 22 or later.');
  }
  if (!fs.existsSync(exe)) {
    throw new Error('Run npm run build and cargo build --locked --manifest-path src-tauri/Cargo.toml first.');
  }

  const port = await reservePort();
  const base = fs.realpathSync.native(os.tmpdir());
  const temp = fs.mkdtempSync(path.join(base, 'DiskMate-ui-smoke-'));
  const profile = path.join(temp, 'profile');
  const dataDir = path.join(temp, 'data');
  const fixture = path.join(temp, '扫描样本');
  let child, cdp, stderr = '';
  try {
    for (const dir of [profile, dataDir, fixture]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ autoUpdate: false }));
    for (const name of ['a.bin', 'b.bin']) fs.writeFileSync(path.join(fixture, name), Buffer.alloc(1024 * 1024, 42));
    child = spawn(exe, [], {
      cwd: projectRoot,
      env: {
        ...process.env,
        DISKMATE_UI_SMOKE: '1',
        DISKMATE_DATA_DIR: dataDir,
        DISKMATE_USER_DATA_DIR: profile,
        WEBVIEW2_USER_DATA_FOLDER: profile,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=${host} --remote-debugging-port=${port}`,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
    await new Promise((resolve, reject) => child.once('error', reject).once('spawn', resolve));
    cdp = connect(await waitForTarget(child, port));
    await cdp.opened;
    const result = await runAudit(cdp, dataDir, fixture);
    if (result.failures.length) throw new Error(result.failures.join('\n'));
    await cdp.evaluate("document.getElementById('tb-close').click()").catch(err => {
      if (err.message !== 'WebView2 connection closed') throw err;
    });
    await waitFor('close button to exit DiskMate', () => child.exitCode !== null);
    if (child.exitCode !== 0) throw new Error(`Unexpected exit code: ${child.exitCode}`);
    console.log(`UI smoke PASS: DiskMate v${version}, ${result.base.pageCount} pages at 1200x800 and 980x640, native scans and window controls`);
  } catch (error) {
    if (stderr) console.error(stderr);
    throw error;
  } finally {
    cdp?.socket.close();
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      child.kill();
      await waitFor('test process to stop', () => child.exitCode !== null || child.signalCode);
    }
    // WebView2 releases profile locks asynchronously. Only remove our own fresh directory.
    await sleep(500);
    const resolved = fs.realpathSync.native(temp);
    if (path.dirname(resolved) !== base || resolved !== temp || !path.basename(temp).startsWith('DiskMate-ui-smoke-')) {
      throw new Error('Temporary directory changed during UI test');
    }
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
