// Reads notes and folders from NoteStore.sqlite. Notes, folders and more share
// one table; the entity number tells them apart. Locked notes are encrypted and
// never listed; deleted notes are never shown.
import { literal, literalList, optional } from './db.mjs';
import { decodeNoteBody } from './notebody.mjs';
import {
  AppleError, appleMsToIso, coreDataMsSql, isoToAppleMs, matcher, pageArgs, pageOf, pageOfAll, requireText,
} from './util.mjs';

const TABLE = 'ZICCLOUDSYNCINGOBJECT';
const TRASH_FOLDER = 1;
const MAX_BODIES = 2000;
const BODY_CHUNK = 100;
const MAX_BODY_CHARS = 100_000;

export function createNotes(store) {
  // Every visible note, newest first, without its body.
  async function readNotes({ id, folderId, since, until } = {}) {
    const [noteEntity, cols] = [await store.entity('ICNote'), await store.columns(TABLE)];
    if (noteEntity === null) return [];
    const note = optional(cols, 'n');
    const folder = optional(cols, 'f');
    const modified = coreDataMsSql(note('ZMODIFICATIONDATE1'));
    const where = [
      `n.Z_ENT = ${literal(noteEntity)}`,
      `ifnull(${note('ZMARKEDFORDELETION')}, 0) = 0`,
      `ifnull(${folder('ZFOLDERTYPE')}, 0) <> ${TRASH_FOLDER}`,
    ];
    if (id !== undefined) where.push(`n.ZIDENTIFIER = ${literal(id)}`);
    if (folderId !== undefined) where.push(`f.ZIDENTIFIER = ${literal(folderId)}`);
    if (since !== undefined) where.push(`${modified} >= ${literal(isoToAppleMs(since, 'since'))}`);
    if (until !== undefined) where.push(`${modified} < ${literal(isoToAppleMs(until, 'until'))}`);
    return store.all(`
      SELECT n.ZIDENTIFIER AS id, ${note('ZTITLE1')} AS title, ${note('ZSNIPPET')} AS snippet, f.ZIDENTIFIER AS folderId,
        ${modified} AS modifiedMs, ${coreDataMsSql(`coalesce(${note('ZCREATIONDATE3')}, ${note('ZCREATIONDATE1')}, NULL)`)} AS createdMs,
        ifnull(${note('ZISPINNED')}, 0) AS pinned, ifnull(${note('ZISPASSWORDPROTECTED')}, 0) AS locked, ${note('ZNOTEDATA')} AS dataPk
      FROM ${TABLE} n LEFT JOIN ${TABLE} f ON f.Z_PK = ${note('ZFOLDER')}
      WHERE ${where.join(' AND ')} ORDER BY modifiedMs DESC, n.Z_PK DESC`);
  }

  // Text of notes by the key of their data row. null: there is data, but it
  // could not be decoded.
  async function readBodies(dataPks) {
    const rows = await store.all(`SELECT Z_PK AS pk, hex(ZDATA) AS data FROM ZICNOTEDATA WHERE Z_PK IN ${literalList(dataPks)}`);
    return new Map(rows.map((row) => [row.pk, row.data ? decodeNoteBody(Buffer.from(row.data, 'hex')) : '']));
  }

  const compact = (note) => ({
    id: note.id,
    title: note.title ?? '',
    snippet: note.snippet ?? '',
    folderId: note.folderId,
    modifiedAt: appleMsToIso(note.modifiedMs),
    pinned: note.pinned === 1,
  });

  async function listNoteFolders(args = {}) {
    const page = pageArgs(args);
    const folderEntity = await store.entity('ICFolder');
    if (folderEntity === null) return pageOfAll([], page);
    const col = optional(await store.columns(TABLE), 'f');
    const folders = await store.all(`SELECT f.ZIDENTIFIER AS id, ${col('ZTITLE2')} AS name FROM ${TABLE} f
      WHERE f.Z_ENT = ${literal(folderEntity)} AND ifnull(${col('ZMARKEDFORDELETION')}, 0) = 0
        AND ifnull(${col('ZFOLDERTYPE')}, 0) <> ${TRASH_FOLDER} ORDER BY name COLLATE NOCASE, f.Z_PK`);
    const counts = new Map();
    for (const note of await readNotes()) {
      if (note.locked === 0) counts.set(note.folderId, (counts.get(note.folderId) ?? 0) + 1);
    }
    return pageOfAll(folders.map(({ id, name }) => ({ id, name: name ?? '', noteCount: counts.get(id) ?? 0 })), page);
  }

  async function listNotes(args = {}) {
    const page = pageArgs(args);
    const notes = await readNotes({ folderId: args.folderId, since: args.since, until: args.until });
    const open = notes.filter((note) => note.locked === 0);
    return pageOfAll(open.map(compact), page, { lockedSkipped: notes.length - open.length });
  }

  async function searchNotes(args = {}) {
    const page = pageArgs(args);
    const contains = matcher(requireText(args.query, 'query'));
    const need = page.offset + page.limit + 1;
    const notes = (await readNotes({ folderId: args.folderId })).filter((note) => note.locked === 0);
    const found = [];
    let at = 0;
    for (; at < notes.length && found.length < need; at += BODY_CHUNK) {
      const chunk = notes.slice(at, at + BODY_CHUNK);
      const inHeading = (note) => contains(note.title) || contains(note.snippet);
      // Older notes than the newest 2000 are searched by title and snippet only.
      const pks = at < MAX_BODIES ? chunk.filter((note) => note.dataPk !== null && !inHeading(note)).map((note) => note.dataPk) : [];
      const bodies = pks.length > 0 ? await readBodies(pks) : new Map();
      found.push(...chunk.filter((note) => inHeading(note) || contains(bodies.get(note.dataPk))));
    }
    const complete = Math.min(at, notes.length) <= MAX_BODIES;
    return pageOf(found.slice(page.offset).map(compact), page, { complete });
  }

  async function getNote(id) {
    const [note] = await readNotes({ id });
    if (!note) throw new AppleError('not_found', 'There is no note with this id on this Mac.');
    if (note.locked === 1) throw new AppleError('locked', 'This note is locked with a password. Unlock it for good in the Notes app to share it.');
    const text = note.dataPk === null ? '' : (await readBodies([note.dataPk])).get(note.dataPk) ?? null;
    if (text === null) throw new AppleError('unavailable', 'The text of this note could not be read. Open the note once in the Notes app, then try again.');
    return {
      ...compact(note),
      createdAt: appleMsToIso(note.createdMs),
      body: text.slice(0, MAX_BODY_CHARS),
      truncated: text.length > MAX_BODY_CHARS,
    };
  }

  const probe = () => store.all(`SELECT Z_PK FROM ${TABLE} LIMIT 1`);

  return { listNoteFolders, listNotes, searchNotes, getNote, probe };
}
