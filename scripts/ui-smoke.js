/* Windows-only Electron UI smoke test. Requires Node.js 22+ (global WebSocket). */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const appDir = path.join(projectRoot, 'app');
const electronExe = path.join(appDir, 'node_modules', 'electron', 'dist', 'electron.exe');
const port = 9300 + (process.pid % 300);
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'DiskMate-ui-smoke-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

if (typeof WebSocket !== 'function') throw new Error('UI smoke test requires Node.js 22 or later.');
if (!fs.existsSync(electronExe)) throw new Error('Electron is not installed. Run npm ci in app first.');

async function waitForTarget(timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const targets = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json());
      const target = targets.find(t => t.type === 'page' && t.title.includes('DiskMate'));
      if (target) return target;
    } catch { }
    await sleep(200);
  }
  throw new Error('Timed out waiting for the DiskMate debug target.');
}

function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  let sequence = 0;
  const pending = new Map();
  const errors = [];

  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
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
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Runtime evaluation failed');
    return result.result.value;
  };
  return { socket, opened, send, evaluate, errors };
}

async function runAudit(cdp) {
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await sleep(800);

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
    for (const page of pages) {
      await cdp.evaluate(`ui.go(${JSON.stringify(page)});true`);
      await sleep(50);
      const layout = await cdp.evaluate(`(()=>{
        const active=document.querySelector('.page.active');
        const style=getComputedStyle(active);
        return {
          activePages:document.querySelectorAll('.page.active').length,
          activeNav:document.querySelectorAll('.nav-item.active').length,
          documentOverflowX:document.documentElement.scrollWidth-document.documentElement.clientWidth,
          clippedByHiddenOverflow:active.scrollHeight>active.clientHeight+1&&style.overflowY==='hidden'
        };
      })()`);
      if (layout.activePages !== 1 || layout.activeNav !== 1 || layout.documentOverflowX || layout.clippedByHiddenOverflow) {
        failures.push(`${width}x${height} ${page}: ${JSON.stringify(layout)}`);
      }
    }
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');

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

  await sleep(250);
  failures.push(...[...new Set(cdp.errors)]);
  return { base, behavior, failures };
}

async function main() {
  const child = spawn(electronExe, [`--remote-debugging-port=${port}`, appDir], {
    cwd: projectRoot,
    env: {
      ...process.env,
      DISKMATE_DATA_DIR: path.join(tempRoot, 'data'),
      DISKMATE_USER_DATA_DIR: path.join(tempRoot, 'profile'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let cdp = null;
  try {
    const target = await waitForTarget();
    cdp = connect(target);
    await cdp.opened;
    const result = await runAudit(cdp);
    if (result.failures.length) throw new Error(result.failures.join('\n'));
    console.log(`UI smoke PASS: ${result.base.pageCount} pages at 1200x800 and 980x640`);
  } finally {
    try { await cdp?.send('Browser.close'); } catch { }
    try { cdp?.socket.close(); } catch { }
    try { child.kill(); } catch { }
    await sleep(300);
    const tempBase = path.resolve(os.tmpdir()) + path.sep;
    const resolvedTemp = path.resolve(tempRoot);
    if (resolvedTemp.startsWith(tempBase) && path.basename(resolvedTemp).startsWith('DiskMate-ui-smoke-')) {
      fs.rmSync(resolvedTemp, { recursive: true, force: true });
    }
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
