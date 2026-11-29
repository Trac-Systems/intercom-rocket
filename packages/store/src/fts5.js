import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

let builtIn;
const libraries = fileURLToPath(new URL('../../../vendor/sqlite-fts5/', import.meta.url));

function fts5BuiltIn(DatabaseSync) {
  if (builtIn !== undefined) return builtIn;
  const probe = new DatabaseSync(':memory:');
  try {
    builtIn = Boolean(probe.prepare("SELECT 1 FROM pragma_module_list WHERE name='fts5'").get());
    return builtIn;
  } finally {
    probe.close();
  }
}

export function openFts5Database(file, options = {}) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  if (fts5BuiltIn(DatabaseSync)) return new DatabaseSync(file, options);
  const { arch, platform } = process;
  const suffix = { darwin: 'dylib', linux: 'so', win32: 'dll' }[platform];
  if (!suffix || !['arm64', 'x64'].includes(arch)) {
    throw new Error('This platform requires a Node build with SQLite FTS5 enabled');
  }
  const primary = platform + '-' + arch;
  const dirs = platform === 'linux' ? [primary, primary + '-musl'] : [primary];
  const db = new DatabaseSync(file, { ...options, allowExtension: true });
  try {
    for (const dir of dirs) {
      try {
        db.loadExtension(join(libraries, dir, 'fts5.' + suffix));
      } catch {
        continue;
      }
      db.enableLoadExtension(false);
      return db;
    }
    throw new Error('Could not load the bundled SQLite FTS5 module for ' + primary);
  } catch (error) {
    db.close();
    throw error;
  }
}
