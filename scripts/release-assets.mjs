import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
const { version, plugins: { updater } } = config;
const key = process.env.TAURI_UPDATER_PUBKEY?.trim() || updater.pubkey.trim();
const repo = 'https://github.com/towersip/DiskMate/releases';
const target = 'x86_64-pc-windows-msvc';
if (!updater.requireSignedVersion || updater.endpoints[0] !== repo + '/latest/download/latest.json') {
  throw new Error('请检查更新清单地址和 requireSignedVersion 配置');
}

function tauri(...args) {
  const cli = fileURLToPath(new URL('../node_modules/@tauri-apps/cli/tauri.js', import.meta.url));
  execFileSync(process.execPath, [cli, ...args], { stdio: 'inherit' });
}

// The Tauri CLI writes base64-wrapped Minisign packets. Fail the release if the
// signing secret does not match the embedded public key or the version is absent.
function verifySignature(bytes, signature) {
  const decode = text => Buffer.from(text, 'base64').toString('utf8').split(/\r?\n/);
  const publicBytes = Buffer.from(decode(key)[1], 'base64').subarray(10);
  const publicKey = createPublicKey({
    format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: publicBytes.toString('base64url') },
  });
  const [, packet, comment, commentSig] = decode(signature);
  const signedHash = Buffer.from(packet, 'base64').subarray(10);
  const metadata = comment.replace(/^trusted comment: /, '');
  const hash = createHash('blake2b512').update(bytes).digest();
  if (!metadata.split('\t').includes('version:' + version)
      || !verify(null, hash, publicKey, signedHash)
      || !verify(null, Buffer.concat([signedHash, Buffer.from(metadata)]), publicKey, Buffer.from(commentSig, 'base64'))) {
    throw new Error('更新签名或版本验证失败，请检查签名密钥是否匹配');
  }
}

function stage(output) {
  const secret = process.env.TAURI_SIGNING_PRIVATE_KEY?.trim();
  if (Boolean(key) !== Boolean(secret)) throw new Error('更新公钥与私钥必须同时配置');
  const name = `DiskMate_${version}_x64-setup.exe`;
  const file = join(output, name);
  mkdirSync(output); // Never include files left over from another release.
  copyFileSync(join('src-tauri/target', target, 'release/bundle/nsis', name), file);
  const bytes = readFileSync(file);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(file + '.sha256', `${sha256}  ${name}\n`);
  if (!key) {
    console.warn('未配置更新密钥，本次仅发布安装包及 SHA-256 校验值。');
    return;
  }

  process.env.TAURI_SIGNING_PRIVATE_KEY = secret;
  process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= '';
  tauri('signer', 'sign', '--app-version', version, file);
  const signature = readFileSync(file + '.sig', 'utf8').trim();
  verifySignature(bytes, signature);
  const url = `${repo}/download/v${version}/${name}`;
  const manifest = {
    version, pub_date: new Date().toISOString(),
    platforms: { 'windows-x86_64': { url, signature } },
  };
  writeFileSync(join(output, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

if (process.argv[2] === 'build') {
  const overlay = { plugins: { updater: { pubkey: key } } };
  tauri('build', '--ci', '--target', target, '--bundles', 'nsis', '--config', JSON.stringify(overlay), '--', '--locked');
} else if (process.argv[2] === 'stage') {
  stage(process.argv[3]);
} else {
  throw new Error('用法：node scripts/release-assets.mjs build | stage <输出目录>');
}
