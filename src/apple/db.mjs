// Read-only access to Apple's SQLite files through the sqlite3 program of macOS.
import { execFile } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { AppleError } from './util.mjs';

const FULL_DISK_ACCESS =
  'Full Disk Access is off for this terminal. Open System Settings > Privacy & Security > Full Disk Access ' +
  'and turn it on for your terminal app, then start again.';

export const permissionDenied = () => new AppleError('permission_denied', FULL_DISK_ACCESS);
export const isPermissionError = (error) => error?.code === 'EPERM' || error?.code === 'EACCES';

// The sqlite3 program cannot bind parameters. Every value that goes into SQL
// must pass through here.
export function literal(value) {
  if (typeof value === 'string') {
    if (value.includes('\0')) throw new AppleError('invalid_arguments', 'A text value contains a NUL character.');
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (Number.isSafeInteger(value)) return String(value);
  throw new AppleError('invalid_arguments', 'A value is not a text or a whole number.');
}
export const literalList = (values) => `(${values.map(literal).join(', ')})`;

function run(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, timeout: 20_000 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (/unable to open database|authorization denied|operation not permitted/i.test(stderr)) return reject(permissionDenied());
      if (error.killed) return reject(new AppleError('timeout', 'Reading the database on this Mac took too long or gave too much data. Try again with a smaller range.'));
      reject(new AppleError('unavailable', `The database on this Mac could not be read: ${stderr.trim() || error.message}`));
    });
  });
}

// One database file. `missing` is the message for "this file does not exist".
export function openStore(sqliteBin, path, missing) {
  const uri = `${pathToFileURL(path).href}?mode=ro`;
  const tables = new Map();

  async function all(sql) {
    // Opening the file first separates "not there" from "not allowed";
    // sqlite3 reports both with the same text.
    try {
      await (await open(path, 'r')).close();
    } catch (error) {
      if (isPermissionError(error)) throw permissionDenied();
      throw new AppleError('unavailable', missing);
    }
    // -init /dev/null: a personal ~/.sqliterc must not change the output.
    const out = await run(sqliteBin, ['-batch', '-init', '/dev/null', '-cmd', '.timeout 5000', '-readonly', '-json', uri, sql]);
    return out.trim() === '' ? [] : JSON.parse(out);
  }

  // Column names of a table; empty when the table does not exist. Layouts
  // differ between macOS versions, so optional columns are looked up once.
  async function columns(table) {
    if (!tables.has(table)) {
      const rows = await all(`SELECT name FROM pragma_table_info(${literal(table)})`);
      tables.set(table, new Set(rows.map((row) => row.name)));
    }
    return tables.get(table);
  }

  // Core Data numbers its entities differently in each database.
  async function entity(name) {
    const rows = await all(`SELECT Z_ENT AS ent FROM Z_PRIMARYKEY WHERE Z_NAME = ${literal(name)}`);
    return rows[0]?.ent ?? null;
  }

  // Changes when the database changes: a cheap way to see if there is anything new to read.
  async function stamp() {
    const parts = await Promise.all([path, `${path}-wal`].map((file) => stat(file).then((info) => `${info.mtimeMs}/${info.size}`, () => '-')));
    return parts.join(' ');
  }

  return { path, all, columns, entity, stamp };
}

// `optional(cols, 'm')('date_edited')` is `m.date_edited`, or NULL when this
// macOS version does not have the column.
export const optional = (cols, alias) => (name) => (cols.has(name) ? `${alias}.${name}` : 'NULL');
