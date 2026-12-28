// A bot that was made for hosted Apple Connect calls the same tools here: limit, offset, cursor and filters
// directly in the arguments. The nested form (page, filters) works too. All data is synthetic.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createApple } from '../src/apple/index.mjs';
import { createSending } from '../src/sending.mjs';
import { openStore } from '../src/store.mjs';
import { createTools } from '../src/tools.mjs';
import { FIXTURE_NOW, buildFixtures } from './fixtures/build.mjs';

const dirs = [];
const newDir = () => { dirs.push(mkdtempSync(join(tmpdir(), 'apple-connect-hosted-'))); return dirs.at(-1); };
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const dir = newDir();
const paths = buildFixtures(dir);
const sendLog = join(dir, 'osascript.log');
process.env.FAKE_OSASCRIPT_LOG = sendLog;
process.env.FAKE_OSASCRIPT_APPEND_DB = paths.messagesDb;
const sends = () => (existsSync(sendLog) ? readFileSync(sendLog, 'utf8').trim().split('\n').filter(Boolean) : []);

const SCOPES = ['messages:read', 'messages:send', 'contacts:read', 'notes:read', 'reminders:read'];
const owner = { id: 'g1', clientId: 'c1', name: 'Test Bot', scopes: SCOPES, sendMode: 'auto' };
const oauth = {
  requestAccess: (_grant, scopes, reason) => ({ requestId: 'ar_1', state: 'pending', scopes, reason }),
  accessRequestState: (_grant, id) => (id === 'ar_1' ? { requestId: id, state: 'approved', scopes: [] } : null),
};
const clock = () => Date.now();
function toolsFor(apple) {
  const store = openStore(join(newDir(), 'home'), clock);
  return createTools({ apple, oauth, clock, sending: createSending({ store, apple, clock, owner: {}, confirmWaitMs: 5 }) });
}
const tools = toolsFor(createApple({ region: 'US', paths, osascriptBin: paths.osascriptBin }));

async function ok(name, args = {}, { grant = owner, on = tools } = {}) {
  const { result, invalid } = await on.call(grant, name, args, 'http://127.0.0.1:1');
  assert.equal(invalid, undefined);
  assert.equal(result.isError, undefined, result.content[0].text);
  return result.structuredContent;
}
async function refused(name, args, grant = owner) {
  const { result, invalid } = await tools.call(grant, name, args, 'http://127.0.0.1:1');
  assert.equal(invalid, undefined);
  assert.equal(result.isError, true);
  return result.structuredContent;
}

const ALEX = 'iMessage;-;+15550100001';
const GROUP = 'iMessage;+;chat100200300';
const ago = (minutes) => new Date(FIXTURE_NOW.getTime() - minutes * 60_000).toISOString();
const day = (days) => ago(-days * 1440);
const numbers = (result) => result.data.map((row) => Number(row.guid.slice(4)));
const ids = (result) => result.data.map((row) => row.id);

// Follows nextCursor to the last page.
async function walk(name, args, key = 'id') {
  const rows = [];
  for (let cursor; cursor !== null;) {
    const result = await ok(name, { ...args, ...(cursor && { cursor }) });
    assert.equal(result.hasMore, result.nextCursor !== null);
    rows.push(...result.data.map((row) => row[key]));
    cursor = result.nextCursor;
  }
  return rows;
}

test('status and connection: state first, sending inside connection', async () => {
  const status = await ok('figment_get_account_status');
  assert.deepEqual([status.state, status.account_status.state], ['ready', 'ready']);
  const connection = await ok('figment_get_messages_connection');
  assert.deepEqual([connection.state, connection.connection.sending, connection.sending], ['ready', 'without_asking', 'without_asking']);
});

test('status: Messages that cannot be read is "pending" with the reason', async () => {
  const none = toolsFor(createApple({ region: 'US', paths: { ...paths, messagesDb: join(dir, 'missing.db') }, osascriptBin: paths.osascriptBin }));
  const status = await ok('figment_get_account_status', {}, { on: none });
  assert.equal(status.state, 'pending');
  assert.match(status.message, /Messages/);
  assert.equal(status.services.notes.ready, true);
});

test('list_conversations: limit, offset, cursor, sort, fields', async () => {
  const first = await ok('figment_list_conversations', { limit: 1, offset: 1, sort: 'recent', fields: 'compact' });
  assert.deepEqual([first.data.map((row) => row.guid), first.total, first.state], [[ALEX], 4, 'ready']);
  assert.deepEqual(await walk('figment_list_conversations', { limit: 3 }, 'guid'), [GROUP, ALEX, 'SMS;-;+15550100003', 'iMessage;-;kim@example.com']);
  assert.deepEqual((await ok('figment_list_conversations', { page: { limit: 1, offset: 1 } })).data, first.data);
});

test('find_person: by name, by number, by group name', async () => {
  const byName = await ok('figment_find_person', { person: 'Alex' });
  assert.deepEqual(byName.data.map((row) => row.chatGuid), [ALEX, GROUP]);
  assert.deepEqual([byName.contacts, byName.complete], ['searched', true]);
  assert.deepEqual(byName.people, [{ name: 'Alex Example', handles: ['+15550100001', '+15550100011', 'alex@example.com'] }]);
  assert.deepEqual(byName.data[1].latest, { text: 'I bring food', date: ago(280), isFromMe: false });
  const byNumber = await ok('figment_find_person', { person: '(555) 010-0001' });
  assert.deepEqual([byNumber.contacts, byNumber.people], ['not_needed', [{ name: null, handles: ['+15550100001'] }]]);
  assert.deepEqual((await ok('figment_find_person', { person: 'camping' })).data.map((row) => row.chatGuid), [GROUP]);
  const noContacts = await ok('figment_find_person', { person: 'Alex' }, { grant: { ...owner, scopes: ['messages:read'] } });
  assert.deepEqual([noContacts.contacts, noContacts.missingScope, noContacts.data], ['scope_required', 'contacts:read', []]);
});

test('find_person: a person in more than 500 conversations', async () => {
  const many = buildFixtures(newDir());
  execFileSync('/usr/bin/sqlite3', [many.messagesDb, `WITH RECURSIVE n(i) AS (SELECT 100 UNION ALL SELECT i + 1 FROM n WHERE i < 700)
    INSERT INTO chat (ROWID, guid, style, chat_identifier) SELECT i, 'iMessage;+;many' || i, 43, 'many' || i FROM n;
    INSERT INTO chat_handle_join SELECT ROWID, 1 FROM chat WHERE ROWID >= 100;`]);
  const on = toolsFor(createApple({ region: 'US', paths: many, osascriptBin: many.osascriptBin }));
  assert.equal((await ok('figment_find_person', { person: '+15550100001' }, { on })).data.length, 603);
});

test('list_messages: pages and filters directly in the arguments', async () => {
  const all = await walk('figment_list_messages', { limit: 5 }, 'guid');
  assert.equal(all.length, 16);
  assert.equal(new Set(all).size, 16);
  assert.deepEqual(numbers(await ok('figment_list_messages', { chatGuid: ALEX, limit: 2, offset: 1, fields: 'full' })), [8, 7]);
  // Both ends count.
  assert.deepEqual(numbers(await ok('figment_list_messages', { since: ago(290), until: ago(280) })), [12, 11]);
  // handle: what this person sent. With isFromMe true: what the owner sent to them.
  assert.deepEqual(numbers(await ok('figment_list_messages', { handle: '+15550100001' })), [12, 9, 8, 7, 4, 3, 1]);
  assert.deepEqual(numbers(await ok('figment_list_messages', { handle: '+15550100001', isFromMe: true })), [5, 2]);
});

test('list_messages: times without a zone are UTC; milliseconds work; wrong times are told', async () => {
  const since = ago(290);
  for (const form of [since, since.replace('.000Z', ''), String(Date.parse(since))]) {
    assert.deepEqual(numbers(await ok('figment_list_messages', { since: form })), [12, 11], form);
  }
  assert.equal((await refused('figment_list_messages', { since: 'yesterday' })).error, 'invalid_filter');
  assert.equal((await refused('figment_list_messages', { since: ago(1), until: ago(2) })).error, 'invalid_filter');
});

test('list_messages: nextSince finds only what is new', async () => {
  const first = await ok('figment_list_messages', { limit: 3 });
  assert.equal(first.nextSince, ago(280));
  assert.deepEqual(numbers(await ok('figment_list_messages', { since: first.nextSince })), [12]);
  assert.equal((await ok('figment_list_messages', { since: ago(5) })).nextSince, ago(5));
  assert.equal((await ok('figment_list_messages', { limit: 3, cursor: first.nextCursor })).nextSince, undefined);
});

test('list_messages: 20 rows without a limit', async () => {
  const big = buildFixtures(newDir());
  addMessages(big, 30);
  const result = await ok('figment_list_messages', {}, { on: toolsFor(createApple({ region: 'US', paths: big, osascriptBin: big.osascriptBin })) });
  assert.deepEqual([result.data.length, result.nextOffset], [20, 20]);
});

test('messages: the nested form gives the same rows', async () => {
  const nested = await ok('figment_list_messages', { chatGuid: GROUP, page: { limit: 1, offset: 1 }, filters: { since: ago(300), isFromMe: false } });
  assert.deepEqual(numbers(nested), [10]);
  assert.deepEqual(nested, await ok('figment_list_messages', { chatGuid: GROUP, limit: 1, offset: 1, since: ago(300), isFromMe: false }));
  assert.deepEqual(numbers(await ok('figment_search_messages', { query: 'bring', page: { limit: 1 }, filters: { isFromMe: true } })), [11]);
  assert.match((await refused('figment_list_messages', { limit: 1, page: { limit: 2 } })).message, /limit only once/);
});

test('search_messages: pages and filters directly in the arguments', async () => {
  assert.deepEqual(numbers(await ok('figment_search_messages', { query: 'BRING', chatGuid: GROUP, handle: '+15550100001', until: ago(280), limit: 5 })), [12]);
  assert.deepEqual(await walk('figment_search_messages', { query: 'bring', limit: 1 }, 'guid'), ['MSG-0012', 'MSG-0011', 'MSG-0010']);
  assert.equal((await refused('figment_search_messages', { query: '  ' })).error, 'invalid_query');
  assert.equal((await refused('figment_search_messages', { query: 'a', chatGuid: 'nothing' })).error, 'chat_not_found');
});

function addMessages({ messagesDb }, count) {
  const start = BigInt(FIXTURE_NOW.getTime() - Date.UTC(2001, 0, 1)) * 1_000_000n;
  // All at one time: the order then comes from the row number alone.
  execFileSync('/usr/bin/sqlite3', [messagesDb, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
    INSERT INTO message (guid, text, handle_id, service, date) SELECT 'BULK-' || i, 'filler ' || i, 1, 'iMessage', ${start} FROM n;
    INSERT INTO chat_message_join SELECT 1, ROWID, date FROM message WHERE guid LIKE 'BULK-%';`]);
}

test('search_messages: nextCursor goes on past the part that one call reads', async () => {
  const big = buildFixtures(newDir());
  addMessages(big, 41_000);
  const on = toolsFor(createApple({ region: 'US', paths: big, osascriptBin: big.osascriptBin }));
  // The fixture messages are all older than the 41,000 fillers, so the first call does not reach them.
  const first = await ok('figment_search_messages', { query: 'on', limit: 1 }, { on });
  assert.deepEqual([first.data.length, first.hasMore], [0, true]);
  const second = await ok('figment_search_messages', { query: 'on', limit: 1, cursor: first.nextCursor }, { on });
  assert.deepEqual([second.data.length, second.hasMore], [1, true]);
  const third = await ok('figment_search_messages', { query: 'on', limit: 50, cursor: second.nextCursor }, { on });
  assert.equal(third.nextCursor, null);
  const found = [...second.data, ...third.data].map((row) => row.guid);
  const small = await ok('figment_search_messages', { query: 'on', limit: 50 });
  assert.deepEqual(found, small.data.map((row) => row.guid));
  assert.equal((await ok('figment_search_messages', { query: 'filler 1000', limit: 1, cursor: first.nextCursor }, { on })).data[0].guid, 'BULK-1000');
});

test('a cursor that is not ours is refused', async () => {
  for (const cursor of ['x', 'bnVsbA', Buffer.from('[-1]').toString('base64url'), Buffer.from('["1"]').toString('base64url')]) {
    assert.equal((await refused('figment_list_notes', { cursor })).error, 'invalid_cursor');
  }
});

test('send_message and get_send_status: hosted inputs, result in data too', async () => {
  const before = sends().length;
  const sent = await ok('figment_send_message', { to: '+15550100002', service: 'iMessage', text: 'hello', idempotencyKey: 'h-1' });
  assert.deepEqual([sent.state, sent.data.state, sent.data.idempotencyKey], ['submitted', 'submitted', 'h-1']);
  assert.equal(sends().length, before + 1);
  assert.equal((await ok('figment_get_send_status', { idempotencyKey: 'h-1' })).data.state, 'submitted');
  assert.equal((await refused('figment_get_send_status', { idempotencyKey: 'nothing' })).error, 'action_not_found');
  assert.equal((await refused('figment_send_message', { to: 'somebody', text: 'x', idempotencyKey: 'h-2' })).error, 'invalid_recipient');
  assert.equal((await refused('figment_send_message', { chatGuid: 'nothing', text: 'x', idempotencyKey: 'h-3' })).error, 'chat_not_found');
});

test('send_message: a file is answered with "not available" and nothing is sent', async () => {
  const before = sends().length;
  for (const text of ['with a file', '']) {
    const answer = await refused('figment_send_message', { chatGuid: ALEX, text, idempotencyKey: 'file-1', attachment: { url: 'https://example.com/a.png', filename: 'a.png' } });
    assert.equal(answer.error, 'attachments_not_available');
  }
  assert.equal(sends().length, before);
  assert.match((await tools.call(owner, 'figment_send_message', { chatGuid: ALEX, text: '', idempotencyKey: 'file-2' })).invalid, /text must be/);
});

test('request_access and get_access_request: hosted scopes that do not exist here are told', async () => {
  assert.equal((await ok('figment_request_access', { scopes: ['notes:read'], reason: 'to read a list' })).requestId, 'ar_1');
  const answer = await refused('figment_request_access', { scopes: ['calendar:read'] });
  assert.deepEqual([answer.error, answer.scopes, answer.requestable], ['scope_unavailable', ['calendar:read'], SCOPES]);
  assert.equal((await ok('figment_get_access_request', { requestId: 'ar_1' })).state, 'approved');
  assert.equal((await refused('figment_get_access_request', { requestId: 'ar_2' })).error, 'access_request_not_found');
});

test('list_contacts and get_contact: pages, and phones as plain text', async () => {
  const [alex] = (await ok('figment_list_contacts', { query: 'alex', limit: 5, fields: 'compact' })).data;
  assert.deepEqual([alex.phones, alex.emails, alex.phoneNumbers], [['(555) 010-0001', '+15550100011'], ['Alex@example.com'], undefined]);
  assert.equal((await walk('figment_list_contacts', { limit: 3 })).length, 4);
  assert.deepEqual(await walk('figment_list_contacts', { page: { limit: 100 } }), await walk('figment_list_contacts', { limit: 3 }));
  const card = (await ok('figment_get_contact', { contactId: alex.id })).data;
  assert.deepEqual([card.phones[0], card.phoneNumbers[0]], ['(555) 010-0001', { label: 'mobile', value: '(555) 010-0001' }]);
  assert.equal((await refused('figment_get_contact', { contactId: 'nobody' })).error, 'contact_not_found');
});

test('notes: folders, list, search and one note', async () => {
  assert.deepEqual(await walk('figment_list_note_folders', { limit: 1 }), ['FOLDER-NOTES', 'FOLDER-RECIPES']);
  assert.deepEqual(ids(await ok('figment_list_note_folders', { page: { limit: 1, offset: 1 } })), ['FOLDER-RECIPES']);
  const all = ['NOTE-BREAD', 'NOTE-PACKING', 'NOTE-LONG', 'NOTE-BROKEN', 'NOTE-EMPTY'];
  assert.deepEqual(await walk('figment_list_notes', { limit: 2 }), all);
  assert.deepEqual(ids(await ok('figment_list_notes', { page: { limit: 2 } })), all.slice(0, 2));
  assert.deepEqual(ids(await ok('figment_list_notes', { folderId: 'FOLDER-NOTES', since: day(-6), until: day(-2), limit: 10, fields: 'compact' })), ['NOTE-PACKING', 'NOTE-LONG']);
  assert.deepEqual(ids(await ok('figment_search_notes', { query: 'tent', folderId: 'FOLDER-NOTES', limit: 1, offset: 0 })), ['NOTE-PACKING']);
  assert.deepEqual(ids(await ok('figment_search_notes', { query: 'tent', page: { limit: 1 } })), ['NOTE-PACKING']);
  assert.equal((await ok('figment_get_note', { noteId: 'NOTE-PACKING' })).data.bodyAvailable, true);
  assert.equal((await refused('figment_get_note', { noteId: 'nothing' })).error, 'note_not_found');
});

test('reminders: lists, due times where both ends count, completed ones latest first', async () => {
  assert.deepEqual(await walk('figment_list_reminder_lists', { limit: 1 }), ['LIST-HOME', 'LIST-WORK']);
  assert.deepEqual(ids(await ok('figment_list_reminder_lists', { page: { limit: 1 } })), ['LIST-HOME']);
  assert.deepEqual(ids(await ok('figment_list_reminders', { dueAfter: day(1), dueBefore: day(3), limit: 10 })), ['REM-REPORT', 'REM-RENT']);
  assert.deepEqual(await walk('figment_list_reminders', { limit: 1 }), ['REM-REPORT', 'REM-RENT', 'REM-PLANTS']);
  assert.deepEqual(ids(await ok('figment_list_reminders', { listId: 'LIST-HOME', query: 'rent', completed: false, page: { limit: 1 }, fields: 'full' })), ['REM-RENT']);
  const other = newDir();
  const more = buildFixtures(other);
  const seconds = (FIXTURE_NOW.getTime() - Date.UTC(2001, 0, 1)) / 1000;
  execFileSync('/usr/bin/sqlite3', [join(more.remindersDir, 'Data-AAAA.sqlite'), `INSERT INTO ZREMCDREMINDER (Z_PK, Z_ENT, ZTITLE, ZCOMPLETED, ZCOMPLETIONDATE, ZLIST, ZCKIDENTIFIER)
    VALUES (90, 30, 'Newer', 1, ${seconds}, 1, 'REM-NEWER');`]);
  const done = await ok('figment_list_reminders', { completed: true }, { on: toolsFor(createApple({ region: 'US', paths: more, osascriptBin: more.osascriptBin })) });
  assert.deepEqual(ids(done), ['REM-NEWER', 'REM-DONE']);
});

test('every tool refuses an unknown field, and publishes the direct inputs', async () => {
  const list = tools.list(owner);
  assert.equal(list.length, 19);
  for (const { name, inputSchema } of list) {
    for (const key of ['chat', 'constructor']) {
      const required = Object.fromEntries((inputSchema.required ?? []).map((input) => [input, input === 'scopes' ? ['notes:read'] : 'text']));
      assert.match((await tools.call(owner, name, { ...required, [key]: 'x' })).invalid, new RegExp(`^${key} is not a known field`), name);
    }
    for (const nested of ['page', 'filters', 'attachment']) assert.equal(nested in inputSchema.properties, false);
  }
  const inputs = (name) => Object.keys(list.find((tool) => tool.name === name).inputSchema.properties).sort();
  assert.deepEqual(inputs('figment_list_messages'), ['chatGuid', 'cursor', 'fields', 'handle', 'isFromMe', 'limit', 'offset', 'since', 'until']);
  assert.deepEqual(inputs('figment_list_reminders'), ['completed', 'cursor', 'dueAfter', 'dueBefore', 'fields', 'limit', 'listId', 'offset', 'query']);
});
