import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { FIXTURE_NOW } from '../fixtures/build.mjs';
import { code, setup } from './helpers.mjs';

const { apple } = setup(after);
const { apple: legacy } = setup(after, { variant: 'legacy' });
const day = (days) => new Date(FIXTURE_NOW.getTime() + days * 86_400_000).toISOString();
const ids = (result) => result.data.map((row) => row.id);

test('note folders: no trash, no deleted folder', async () => {
  assert.deepEqual((await apple.listNoteFolders()).data, [
    { id: 'FOLDER-NOTES', name: 'Notes', noteCount: 4 }, { id: 'FOLDER-RECIPES', name: 'Recipes', noteCount: 1 },
  ]);
});

test('notes: newest first, without locked, deleted and trashed ones', async () => {
  const result = await apple.listNotes();
  assert.deepEqual(ids(result), ['NOTE-BREAD', 'NOTE-PACKING', 'NOTE-LONG', 'NOTE-BROKEN', 'NOTE-EMPTY']);
  assert.equal(result.lockedSkipped, 1);
  assert.deepEqual(result.data[0], {
    id: 'NOTE-BREAD', title: 'Rye bread', snippet: '500 g flour', folderId: 'FOLDER-RECIPES', modifiedAt: day(-1), pinned: true,
  });
  assert.deepEqual(ids(await apple.listNotes({ folderId: 'FOLDER-RECIPES' })), ['NOTE-BREAD']);
  assert.deepEqual(ids(await apple.listNotes({ since: day(-6), until: day(-1) })), ['NOTE-PACKING', 'NOTE-LONG']);
});

test('notes: search in title, snippet and body', async () => {
  const search = async (query, more) => ids(await apple.searchNotes({ query, ...more }));
  assert.deepEqual(await search('PACKING'), ['NOTE-PACKING']);
  assert.deepEqual(await search('head lamp'), ['NOTE-PACKING']);
  assert.deepEqual(await search('🍞\nSecret step: 100% patience, it\'s "slow"'), ['NOTE-BREAD']);
  assert.deepEqual(await search('tent'), ['NOTE-PACKING']);
  assert.deepEqual(await search('private'), []);
  assert.deepEqual(await search('tent', { folderId: 'FOLDER-RECIPES' }), []);
  assert.equal((await apple.searchNotes({ query: 'tent' })).complete, true);
});

test('notes: full text', async () => {
  const note = await apple.getNote('NOTE-PACKING');
  assert.deepEqual([note.body, note.truncated, note.createdAt], ['Packing list\nTent, stove\nHead lamp', false, day(-12)]);
  const long = await apple.getNote('NOTE-LONG');
  assert.deepEqual([long.body.length, long.truncated], [100_000, true]);
  assert.equal((await apple.getNote('NOTE-EMPTY')).body, '');
  await assert.rejects(apple.getNote('NOTE-LOCKED'), code('locked'));
  await assert.rejects(apple.getNote('NOTE-TRASHED'), code('not_found'));
  await assert.rejects(apple.getNote('NOTE-BROKEN'), code('unavailable'));
  assert.equal((await legacy.getNote('NOTE-PACKING')).createdAt, day(-12));
});

test('reminder lists: from every account, without smart lists', async () => {
  assert.deepEqual((await apple.listReminderLists()).data, [
    { id: 'LIST-HOME', name: 'Home', openCount: 2 }, { id: 'LIST-WORK', name: 'Work', openCount: 1 },
  ]);
});

test('reminders: open ones by due date, no date last', async () => {
  const result = await apple.listReminders();
  assert.deepEqual(ids(result), ['REM-REPORT', 'REM-RENT', 'REM-PLANTS']);
  assert.deepEqual(result.data[1], {
    id: 'REM-RENT', title: 'Pay rent', listId: 'LIST-HOME', due: day(3), allDay: false, completed: false, priority: 1, flagged: true,
  });
  assert.deepEqual([result.data[0].allDay, result.data[2].due], [true, null]);
});

test('reminders: filters and full details', async () => {
  assert.deepEqual(ids(await apple.listReminders({ listId: 'LIST-WORK' })), ['REM-REPORT']);
  assert.deepEqual(ids(await apple.listReminders({ dueAfter: day(1), dueBefore: day(3) })), ['REM-REPORT']);
  assert.deepEqual(ids(await apple.listReminders({ query: 'BANK' })), ['REM-RENT']);
  const [done] = (await apple.listReminders({ completed: true, full: true })).data;
  assert.deepEqual([done.id, done.completedAt, done.createdAt, done.modifiedAt, done.notes], ['REM-DONE', day(-4), day(-20), day(-10), null]);
});

test('reminders: older layout without the flag column', async () => {
  const result = await legacy.listReminders();
  assert.deepEqual(ids(result), ['REM-REPORT', 'REM-RENT', 'REM-PLANTS']);
  assert.equal(result.data[1].flagged, false);
});
