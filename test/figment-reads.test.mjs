// What figment.so gets from a paired Mac, on synthetic data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, test } from 'node:test';
import { APPS, createReads } from '../src/figment/reads.mjs';
import { setup } from './apple/helpers.mjs';

const { apple, paths } = setup(after);
const sql = (text) => execFileSync('/usr/bin/sqlite3', [paths.messagesDb, text]);
const reads = createReads({ apple, apps: APPS });
const ask = async (operation, params = {}) => { const answer = await reads.answer(operation, params); assert.equal(answer.ok, true, JSON.stringify(answer)); return answer.data; };
const page = { limit: 50, offset: 0 };

test('conversations and messages have the fields that figment.so reads', async () => {
  const chats = await ask('messages.chats', { ...page, sort: 'recent' });
  assert.equal(chats.order, 'recent');
  assert.deepEqual(chats.items.slice(0, 2).map((chat) => [chat.guid, chat.style, chat.lastMessage.text]), [
    ['iMessage;+;chat100200300', 43, 'I bring food'], ['iMessage;-;+15550100001', 45, 'Removed a heart from “Yes, at noon”']]);
  assert.equal((await ask('messages.chat', { chatGuid: 'SMS;-;+15550100003' })).guid, 'SMS;-;+15550100003');
  const list = await ask('messages.list', { chatGuid: 'iMessage;-;+15550100001', limit: 3, offset: 0 });
  assert.deepEqual([list.hasMore, list.nextOffset, list.historyComplete], [true, 3, true]);
  const photos = (await ask('messages.list', { chatGuid: 'iMessage;-;+15550100001', ...page })).items.find((row) => row.attachments);
  assert.equal(photos.attachments.length, 2);
  // Both ends of a time range are inside it.
  const at = Date.parse(photos.date);
  assert.deepEqual((await ask('messages.list', { since: at, until: at, ...page })).items.map((row) => row.guid), [photos.guid]);
});

test('a search goes on past the part that one read takes, and says when it is complete', async () => {
  const rows = [];
  const fake = { searchMessages: async ({ start, limit }) => {
    rows.push(limit);
    const part = start?.id ?? 0;
    return { data: [{ guid: `m${part}`, text: 'x' }], hasMore: false, scanned: 40_000, ...(part < 2 ? { older: { start: { id: part + 1 }, offset: 0 } } : {}) };
  } };
  const search = createReads({ apple: fake, apps: ['messages'] });
  const { data } = await search.answer('messages.search', { query: 'x', limit: 10, offset: 0 });
  assert.deepEqual([data.items.length, data.scanned, data.historyComplete, data.hasMore], [3, 120_000, true, false]);
  assert.deepEqual(rows, [10, 9, 8]);
  // Slow: it stops, and says that older messages were not searched.
  let time = 0;
  const slow = createReads({ apple: { searchMessages: async (args) => { time += 20_000; return fake.searchMessages(args); } }, apps: ['messages'], now: () => time });
  assert.equal((await slow.answer('messages.search', { query: 'x', limit: 10, offset: 0 })).data.historyComplete, false);
});

test('a sign-in code of Figment is left out before the page and the search are made', async () => {
  const codes = { senders: ['5550100003'], anySender: false };
  sql(`UPDATE message SET text = '123456 is your Figment code. Do not share it.' WHERE guid = 'MSG-0014'`);
  const all = await ask('messages.search', { query: 'figment', ...page });
  assert.equal(all.items.length, 1);
  assert.equal(all.figmentCodesExcluded, undefined);
  const hidden = await ask('messages.search', { query: 'figment', ...page, figmentCodes: codes });
  assert.deepEqual([hidden.items.length, hidden.figmentCodesExcluded, hidden.hasMore], [0, true, false]);
  assert.equal((await ask('messages.list', { chatGuid: 'SMS;-;+15550100003', ...page, figmentCodes: codes })).items.length, 2);
  assert.equal((await ask('messages.search', { query: 'figment', ...page, figmentCodes: { senders: ['5550100002'] } })).items.length, 1, 'another sender');
  assert.equal((await ask('messages.search', { query: 'figment', ...page, figmentCodes: { senders: [], anySender: true } })).items.length, 0);
  assert.deepEqual(await reads.answer('messages.list', { ...page, figmentCodes: { senders: ['not a sender!'] } }), { ok: false, error: 'figment_codes_invalid' });
});

test('contacts, notes and reminders have the fields that figment.so reads', async () => {
  const contacts = await ask('contacts.list', { ...page, query: 'alex', fields: 'full' });
  assert.deepEqual(contacts.items[0].emails, ['Alex@example.com']);
  assert.equal(contacts.items[0].emailAddresses[0].label, 'work');
  assert.equal((await ask('contacts.list', { ...page, fields: 'compact' })).items[0].note, undefined);
  assert.equal((await ask('contacts.get', { contactId: contacts.items[0].id })).contact.note, 'Likes rye bread');
  assert.deepEqual((await ask('contacts.resolve', { handles: ['+15550100001', '+15550109999'] })).items.map((row) => row.name), ['Alex Example', null]);
  const notes = await ask('notes.list', page);
  const note = (await ask('notes.get', { noteId: notes.items[0].id })).note;
  assert.deepEqual([note.bodyAvailable, typeof note.body], [true, 'string']);
  assert.ok((await ask('notes.folders', page)).items.length > 0);
  assert.ok((await ask('reminders.lists', page)).items.length > 0);
  const due = (await ask('reminders.list', { ...page, fields: 'full' })).items.find((row) => row.due);
  assert.ok('createdAt' in due);
  assert.ok((await ask('reminders.list', { ...page, dueBefore: Date.parse(due.due) })).items.some((row) => row.id === due.id), 'the end of the range is inside it');
});

test('an app that is off on this Mac is not offered and not read; nothing that sends exists', async () => {
  const some = createReads({ apple: { listConversations: () => { throw new Error('must not run'); } }, apps: ['notes'] });
  assert.deepEqual(some.operations, ['messages.status', 'notes.folders', 'notes.list', 'notes.get', 'notes.search']);
  assert.deepEqual(await some.answer('messages.chats', page), { ok: false, error: 'app_off' });
  assert.deepEqual(await some.answer('messages.status', {}), { ok: true, data: {} });
  for (const name of ['messages.send', 'constructor', '__proto__', 'toString']) assert.deepEqual(await reads.answer(name, {}), { ok: false, error: 'app_off' });
  assert.ok(reads.operations.every((name) => !/send|create|update|delete|write/.test(name)));
});

test('an error is one word, and a page that is too large gets fewer rows', async () => {
  assert.deepEqual(await reads.answer('messages.chat', { chatGuid: 'none' }), { ok: false, error: 'not_found' });
  assert.deepEqual(await reads.answer('contacts.list', { limit: 5000 }), { ok: false, error: 'invalid_arguments' });
  const broken = createReads({ apple: { listNotes: async () => { throw new Error('/Users/someone/secret'); } }, apps: ['notes'] });
  assert.deepEqual(await broken.answer('notes.list', page), { ok: false, error: 'failed' });
  const big = createReads({ apple: { listNotes: async () => ({ data: Array.from({ length: 8 }, (_, id) => ({ id, text: 'x'.repeat(300_000) })), offset: 10, nextOffset: null, hasMore: false }) }, apps: ['notes'] });
  const { data } = await big.answer('notes.list', page);
  assert.deepEqual([data.items.length, data.nextOffset, data.hasMore, data.pageSizeReduced], [2, 12, true, true]);
});
