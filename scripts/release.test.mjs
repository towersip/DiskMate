import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

test('sync versions, reject mismatched tags, and stage signed and unsigned releases', t => {
  const root = mkdtempSync(join(tmpdir(), 'diskmate-release-'));
  t.after(() => {
    if (dirname(realpathSync(root)) === realpathSync(tmpdir())) rmSync(root, { recursive: true });
  });
  const env = { ...process.env, TAURI_UPDATER_PUBKEY: '', TAURI_SIGNING_PRIVATE_KEY: '', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' };
  const run = (...args) => execFileSync(process.execPath, args, { cwd: root, env, stdio: 'pipe' });
  const bump = 'scripts/release-bump.mjs';
  const stage = resolve('scripts/release-assets.mjs');
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'src-tauri'));
  for (const file of [bump, 'package.json', 'package-lock.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/tauri.conf.json']) {
    copyFileSync(file, join(root, file));
  }
  run(bump, '5.6.7');
  run(bump, '--check', 'v5.6.7');
  assert.throws(() => run(bump, '--check', 'v5.6.8'));
  assert.throws(() => run(bump, '5.7.0-beta'));
  assert.equal(JSON.parse(readFileSync(join(root, 'package-lock.json'))).packages[''].version, '5.6.7');

  const configPath = join(root, 'src-tauri/tauri.conf.json');
  const config = JSON.parse(readFileSync(configPath));
  config.plugins.updater.pubkey = '';
  writeFileSync(configPath, JSON.stringify(config));
  const bundle = join(root, 'src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis');
  mkdirSync(bundle, { recursive: true });
  const exe = 'DiskMate_5.6.7_x64-setup.exe';
  const fixture = 'DiskMate test fixture';
  writeFileSync(join(bundle, exe), fixture);
  run(stage, 'stage', 'unsigned');
  assert.deepEqual(readdirSync(join(root, 'unsigned')).sort(), [exe, exe + '.sha256']);
  const sha = createHash('sha256').update(fixture).digest('hex');
  assert.equal(readFileSync(join(root, 'unsigned', exe + '.sha256'), 'utf8'), `${sha}  ${exe}\n`);

  const cli = resolve('node_modules/@tauri-apps/cli/tauri.js');
  const key = join(root, 'temporary.key');
  run(cli, 'signer', 'generate', '--ci', '-w', key);
  env.TAURI_UPDATER_PUBKEY = readFileSync(key + '.pub', 'utf8');
  assert.throws(() => run(stage, 'stage', 'missing-key'));
  env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(key, 'utf8');
  run(stage, 'stage', 'signed');
  const manifest = JSON.parse(readFileSync(join(root, 'signed/latest.json')));
  const asset = manifest.platforms['windows-x86_64'];
  assert.equal(manifest.version, '5.6.7');
  assert.equal(asset.url, `https://github.com/towersip/DiskMate/releases/download/v5.6.7/${exe}`);
  assert.equal(asset.signature, readFileSync(join(root, 'signed', exe + '.sig'), 'utf8').trim());

  run(cli, 'signer', 'generate', '--ci', '-w', key + '.other');
  env.TAURI_UPDATER_PUBKEY = readFileSync(key + '.other.pub', 'utf8');
  assert.throws(() => run(stage, 'stage', 'wrong-key'), /更新签名或版本验证失败/);
});

test('startup preferences, manual check, confirmation and unsigned fallback', async () => {
  let startup, accepted = false, signed = true, config = { autoUpdate: false };
  const actions = [];
  const buttons = new Map();
  function $(id) {
    if (!buttons.has(id)) buttons.set(id, {
      style: {}, addEventListener(event, listener) { this[event] = listener; },
    });
    return buttons.get(id);
  }
  await runInNewContext(readFileSync('app/updater.js', 'utf8'), {
    $, AbortSignal, esc: String, window: { __TAURI__: { app: { getVersion: () => '4.0.0' } } },
    loadConfig: () => config, saveConfig: next => { config = next; },
    setTimeout: fn => { startup = fn; }, clearTimeout() {},
    ui: { confirm: () => accepted, busy() {}, toast() {} },
    desktop: { openExternal: url => actions.push(url) },
    listen: () => () => {},
    invoke(command, params) {
      actions.push(command);
      if (!signed) throw new Error('no public key');
      if (command === 'check_update') return '4.0.1';
      assert.equal(params.version, '4.0.1');
    },
    fetch: () => ({ ok: true, json: () => ({ tag_name: 'v4.0.2', html_url: 'https://example.org' }) }),
  });
  await startup();
  assert.deepEqual(actions, []);
  const manual = $('#upd-check').click;
  await manual();
  $('#upd-skip').onclick();
  assert.equal(config.skipVersion, '4.0.1');
  $('#upd-auto').checked = true;
  $('#upd-auto').change();
  await startup();
  assert.equal($('#upd-open').style.display, 'none');
  await manual();
  assert.equal($('#upd-open').style.display, '');
  await $('#upd-open').onclick();
  assert.ok(!actions.includes('install_update'));
  accepted = true;
  await $('#upd-open').onclick();
  assert.equal(actions.at(-1), 'install_update');

  signed = false;
  await manual();
  await $('#upd-open').onclick();
  assert.equal(actions.at(-1), 'https://github.com/towersip/DiskMate/releases/latest');
  assert.equal(actions.filter(action => action === 'install_update').length, 1);
});
