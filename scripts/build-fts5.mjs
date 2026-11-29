import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const source = resolve(import.meta.dirname, '../vendor/sqlite-fts5/source');
const output = resolve(process.argv[2] ?? join(source, '..'));
const targets = [
  ['darwin-arm64', 'cc', ['-arch', 'arm64', '-mmacosx-version-min=11.0', '-dynamiclib'], 'dylib'],
  ['darwin-x64', 'cc', ['-arch', 'x86_64', '-mmacosx-version-min=10.15', '-dynamiclib'], 'dylib'],
  ['linux-x64', 'zig', ['cc', '-target', 'x86_64-linux-gnu.2.17', '-shared'], 'so'],
  ['linux-arm64', 'zig', ['cc', '-target', 'aarch64-linux-gnu.2.17', '-shared'], 'so'],
  ['linux-x64-musl', 'zig', ['cc', '-target', 'x86_64-linux-musl', '-shared'], 'so'],
  ['linux-arm64-musl', 'zig', ['cc', '-target', 'aarch64-linux-musl', '-shared'], 'so'],
  ['win32-x64', 'zig', ['cc', '-target', 'x86_64-windows-gnu', '-shared'], 'dll'],
  ['win32-arm64', 'zig', ['cc', '-target', 'aarch64-windows-gnu', '-shared'], 'dll'],
];
const headers = ['sqlite3ext.h','stdint.h','inttypes.h','string.h','assert.h','stddef.h','stdio.h','stdlib.h'];
const pass = process.argv[3];
for (const [platform, command, args, extension] of targets) {
  if (pass && pass !== platform) continue;
  const dir = join(output, platform);
  mkdirSync(dir, { recursive: true });
  const linker = command === 'zig' ? ['-s'] : ['-Wl,-install_name,@rpath/fts5.dylib'];
  execFileSync(command, [...args, '-std=c99', '-DNDEBUG', '-O2', '-fPIC', '-g0', ...linker,
    ...headers.flatMap(header => ['-include', header]), '-I' + source, join(source, 'fts5.c'),
    '-o', join(dir, 'fts5.' + extension)], { stdio: 'inherit' });
}
