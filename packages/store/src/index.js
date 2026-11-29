import { openDatabase } from './database.js';
import { onEvict } from './prune.js';

export function openStore(options) {
  const db = openDatabase(options, []);
  return { ...db, onEvict: fn => onEvict(db.writer, fn) };
}
