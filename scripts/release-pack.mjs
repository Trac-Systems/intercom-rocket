import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = resolve(import.meta.dirname, '..');
const paths = [
  'README.md', 'LICENSE.md', 'SKILL.md', 'agenthub.json', 'package.json', 'package-lock.json', 'bin/rocket.js',
  'src', 'docs/API.md', 'docs/ATTRIBUTION.md', 'page/index.html', 'page/app.js', 'page/styles.css', 'page/theme-boot.js',
  'page/assets', 'page/lib', 'page/vendor', 'page/views', ':(top,glob)packages/*/package.json',
  ':(top,glob)packages/*/src/**/*.js', 'packages/net/vendor', 'packages/social-addon/bin/gator-social.js',
  'vendor/sqlite-fts5',
];
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Clear timestamps in Git's ustar output and recalculate the affected header checksums.
function normalizeTar(tar) {
  const block = 512;
  for (let offset = 0; offset < tar.length && tar[offset] !== 0;) {
    const header = tar.subarray(offset, offset + block);
    const size = Number.parseInt(header.toString('ascii', 124, 136), 8);
    header.write('00000000000\0', 136, 'ascii');
    header.fill(32, 148, 156);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    offset += block * (1 + Math.ceil(size / block));
  }
}

export function packRelease(output) {
  const tree = git('rev-parse', 'HEAD^{tree}');
  const fromTree = filename => JSON.parse(git('show', tree + ':' + filename));
  const { version } = fromTree('package.json');
  const lock = fromTree('package-lock.json');
  const manifest = fromTree('agenthub.json');
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(version) || lock.version !== version ||
    lock.packages[''].version !== version || manifest.version !== version || manifest.source.tag !== 'v' + version) {
    throw new Error('Package, lockfile and manifest versions must agree');
  }
  const asset = 'intercom-rocket-' + version + '.tgz';
  mkdirSync(output, { recursive: true });
  const temp = mkdtempSync(join(output, '.pack-'));
  try {
    const tar = join(temp, 'runtime.tar');
    git('-c', 'tar.umask=0022', '-c', 'core.autocrlf=false', 'archive', '--format=tar',
      '--output=' + tar, tree, '--', ...paths);
    const entries = readFileSync(tar);
    normalizeTar(entries);
    const packed = gzipSync(entries, { level: 9 });
    packed[9] = 255;
    manifest.source.sha256 = sha256(packed);
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    writeFileSync(join(temp, asset), packed);
    writeFileSync(join(temp, 'agenthub.json'), manifestBytes);
    writeFileSync(join(temp, 'SHA256SUMS'), manifest.source.sha256 + '  ' + asset + '\n' + sha256(manifestBytes) + '  agenthub.json\n');
    for (const name of [asset, 'agenthub.json', 'SHA256SUMS']) renameSync(join(temp, name), join(output, name));
    return asset;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const output = resolve(process.argv[2] ?? join(root, 'dist'));
  console.log('Packed ' + packRelease(output) + ', SHA256SUMS and agenthub.json');
}
