// Reads reminders. Each account has its own `Data-*.sqlite` file.
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isPermissionError, literal, openStore, optional, permissionDenied } from './db.mjs';
import {
  AppleError, appleMsToIso, coreDataMsSql, isoToAppleMs, matcher, pageArgs, pageOfAll, requireText,
} from './util.mjs';

const MISSING = 'Reminders has no data on this Mac yet. Open the Reminders app once.';

export function createReminders({ sqliteBin, dir }) {
  const stores = new Map(); // Keeps the column cache of each file.

  async function openStores() {
    let names;
    try {
      names = await readdir(dir);
    } catch (error) {
      if (isPermissionError(error)) throw permissionDenied();
      throw new AppleError('unavailable', MISSING);
    }
    const found = [];
    for (const name of names.filter((file) => /^Data-.*\.sqlite$/.test(file)).sort()) {
      const path = join(dir, name);
      if (!stores.has(path)) stores.set(path, openStore(sqliteBin, path, MISSING));
      if ((await stores.get(path).columns('ZREMCDREMINDER')).size > 0) found.push(stores.get(path));
    }
    if (found.length === 0) throw new AppleError('unavailable', MISSING);
    return found;
  }

  // Limits a query to one kind of row, when the database names that kind.
  async function entitySql(store, alias, cols, name) {
    const entity = cols.has('Z_ENT') ? await store.entity(name) : null;
    return entity === null ? '1' : `${alias}.Z_ENT = ${literal(entity)}`;
  }

  // An item without an Apple identifier gets one from its file and row number.
  const idOf = (store, row) => row.id ?? `${basename(store.path, '.sqlite')}/${row.pk}`;

  async function readStore(store) {
    const listCols = await store.columns('ZREMCDBASELIST');
    const lists = new Map();
    if (listCols.size > 0) {
      const col = optional(listCols, 'l');
      const rows = await store.all(`SELECT l.Z_PK AS pk, ${col('ZCKIDENTIFIER')} AS id, ${col('ZNAME')} AS name,
        ifnull(${col('ZMARKEDFORDELETION')}, 0) AS deleted FROM ZREMCDBASELIST l
        WHERE ${await entitySql(store, 'l', listCols, 'REMCDList')}`);
      for (const row of rows) lists.set(row.pk, { id: idOf(store, row), name: row.name ?? '', deleted: row.deleted === 1 });
    }
    const cols = await store.columns('ZREMCDREMINDER');
    const col = optional(cols, 'r');
    const rows = await store.all(`
      SELECT r.Z_PK AS pk, ${col('ZCKIDENTIFIER')} AS id, r.ZTITLE AS title, r.ZLIST AS listPk, ifnull(${col('ZCOMPLETED')}, 0) AS completed,
        ${coreDataMsSql(col('ZDUEDATE'))} AS dueMs, ifnull(${col('ZALLDAY')}, 0) AS allDay, ifnull(${col('ZPRIORITY')}, 0) AS priority,
        ifnull(${col('ZFLAGGED')}, 0) AS flagged, ${col('ZNOTES')} AS notes, ${coreDataMsSql(col('ZCREATIONDATE'))} AS createdMs,
        ${coreDataMsSql(col('ZLASTMODIFIEDDATE'))} AS modifiedMs, ${coreDataMsSql(col('ZCOMPLETIONDATE'))} AS completedMs
      FROM ZREMCDREMINDER r WHERE ifnull(${col('ZMARKEDFORDELETION')}, 0) = 0
        AND ${await entitySql(store, 'r', cols, 'REMCDReminder')}`);
    return {
      lists: [...lists.values()].filter((list) => !list.deleted),
      reminders: rows
        .filter((row) => !lists.get(row.listPk)?.deleted)
        .map((row) => ({ ...row, id: idOf(store, row), listId: lists.get(row.listPk)?.id ?? null })),
    };
  }

  async function readAll() {
    const parts = await Promise.all((await openStores()).map(readStore));
    return { lists: parts.flatMap((part) => part.lists), reminders: parts.flatMap((part) => part.reminders) };
  }

  const toRow = (full) => (row) => ({
    id: row.id,
    title: row.title ?? '',
    listId: row.listId,
    due: appleMsToIso(row.dueMs),
    allDay: row.allDay === 1,
    completed: row.completed === 1,
    priority: row.priority,
    flagged: row.flagged !== 0,
    ...(full && {
      notes: row.notes ?? null,
      createdAt: appleMsToIso(row.createdMs),
      modifiedAt: appleMsToIso(row.modifiedMs),
      completedAt: appleMsToIso(row.completedMs),
    }),
  });

  async function listReminderLists(args = {}) {
    const page = pageArgs(args);
    const { lists, reminders } = await readAll();
    const rows = lists
      .map(({ id, name }) => ({ id, name, openCount: reminders.filter((item) => item.listId === id && item.completed === 0).length }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en') || (a.id < b.id ? -1 : 1));
    return pageOfAll(rows, page);
  }

  async function listReminders(args = {}) {
    const page = pageArgs(args);
    const { listId, completed = false, dueBefore, dueAfter, query } = args;
    const before = dueBefore === undefined ? null : isoToAppleMs(dueBefore, 'dueBefore');
    const after = dueAfter === undefined ? null : isoToAppleMs(dueAfter, 'dueAfter');
    const contains = query === undefined ? null : matcher(requireText(query, 'query'));
    // Open ones: the nearest due date first. Completed ones: the latest first.
    const order = (row) => (completed ? -(row.completedMs ?? -Infinity) : row.dueMs ?? Infinity);
    const rows = (await readAll()).reminders
      .filter((row) => (row.completed === 1) === completed)
      .filter((row) => listId === undefined || row.listId === listId)
      .filter((row) => before === null || (row.dueMs !== null && row.dueMs < before))
      .filter((row) => after === null || (row.dueMs !== null && row.dueMs >= after))
      .filter((row) => !contains || contains(row.title) || contains(row.notes))
      .sort((a, b) => (order(a) === order(b) ? 0 : order(a) - order(b))
        || (a.title ?? '').localeCompare(b.title ?? '', 'en') || (a.id < b.id ? -1 : 1));
    return pageOfAll(rows.map(toRow(args.full)), page);
  }

  const probe = openStores; // Reading the columns of each file is the tiny read.

  return { listReminderLists, listReminders, probe };
}
