import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, test } from 'node:test';
import { FIXTURE_NOW } from '../fixtures/build.mjs';
import { code, setup } from './helpers.mjs';

const { apple } = setup(after);
const { apple: legacy } = setup(after, { variant: 'legacy' });
const ALEX = 'iMessage;-;+15550100001';
const GROUP = 'iMessage;+;chat100200300';
const ago = (minutes) => new Date(FIXTURE_NOW.getTime() - minutes * 60_000).toISOString();
const guids = (result) => result.data.map((row) => Number(row.guid.slice(4)));

test('conversations: newest first, with people and the last message', async () => {
  const result = await apple.listConversations();
  assert.deepEqual(result.data.map((row) => row.guid), [GROUP, ALEX, 'SMS;-;+15550100003', 'iMessage;-;kim@example.com']);
  assert.equal(result.total, 4);
  assert.deepEqual(result.data[0], {
    guid: GROUP, displayName: 'Camping Trip', chatIdentifier: 'chat100200300', isGroup: true, service: 'iMessage',
    participants: ['+15550100001', '+15550100002'],
    lastMessage: { text: 'I bring food', date: ago(280), isFromMe: false }, // Not the group rename.
    lastActivityAt: ago(270),
  });
  assert.equal(result.data[1].displayName, null);
  assert.equal(result.data[2].service, 'SMS');
});

test('conversations: pages join without gaps', async () => {
  const first = await apple.listConversations({ limit: 3 });
  assert.deepEqual([first.hasMore, first.nextOffset], [true, 3]);
  const second = await apple.listConversations({ limit: 3, offset: 3 });
  assert.deepEqual([second.data.length, second.hasMore, second.nextOffset], [1, false, null]);
});

test('messages of one chat: only real messages, each with its details', async () => {
  const result = await apple.listMessages({ chatGuid: ALEX });
  assert.deepEqual(guids(result), [9, 8, 7, 5, 4, 3, 2, 1]);
  const row = Object.fromEntries(result.data.map((message) => [Number(message.guid.slice(4)), message]));
  assert.deepEqual(row[1], {
    guid: 'MSG-0001', text: 'Lunch on Friday?', date: ago(600), isFromMe: false, handle: '+15550100001', chatGuid: ALEX,
    chatIdentifier: '+15550100001', isGroup: false, service: 'iMessage',
  });
  assert.equal(row[2].handle, null);
  assert.equal(row[3].text, 'The door code is only in the blob 🔑');
  assert.equal(row[4].reaction, 'love');
  assert.equal(row[9].reaction, 'removed');
  assert.equal(row[5].edited, true);
  assert.deepEqual([row[7].text, row[7].attachments], ['', 2]);
});

test('messages: all chats, filters and pages', async () => {
  const all = guids(await apple.listMessages());
  assert.equal(all.length, 16);
  const paged = [];
  for (let offset = 0; offset !== null;) {
    const page = await apple.listMessages({ limit: 5, offset });
    paged.push(...guids(page));
    offset = page.nextOffset;
  }
  assert.deepEqual(paged, all);
  assert.deepEqual(guids(await apple.listMessages({ since: ago(290), until: ago(280) })), [11]);
  assert.deepEqual(guids(await apple.listMessages({ chatGuid: GROUP, isFromMe: true })), [11]);
  // Alex in both chats, and own messages only from the one-to-one chat.
  assert.deepEqual(guids(await apple.listMessages({ handle: '(555) 010-0001' })), [12, 9, 8, 7, 5, 4, 3, 2, 1]);
  assert.deepEqual(guids(await apple.listMessages({ handle: 'KIM@example.com' })), [18, 17]);
  assert.deepEqual(guids(await apple.listMessages({ handle: '+15550109999' })), []);
});

test('messages: wrong arguments say what is wrong', async () => {
  await assert.rejects(apple.listMessages({ limit: 101 }), code('invalid_arguments'));
  await assert.rejects(apple.listMessages({ offset: -1 }), code('invalid_arguments'));
  await assert.rejects(apple.listMessages({ since: 'yesterday' }), code('invalid_arguments'));
  await assert.rejects(apple.searchMessages({ query: ' ' }), code('invalid_arguments'));
  await assert.rejects(apple.listMessages({ chatGuid: "x' OR '1'='1" }), code('not_found'));
});

test('search: finds text in blobs, any case, and special characters exactly', async () => {
  assert.deepEqual(guids(await apple.searchMessages({ query: 'DOOR CODE' })), [3]);
  assert.deepEqual(guids(await apple.searchMessages({ query: "it's 100% \"DONE\" 🎉\nnext_step: c:\\" })), [8]);
  assert.deepEqual(guids(await apple.searchMessages({ query: '%' })), [8]);
  assert.deepEqual(guids(await apple.searchMessages({ query: 'unsent' })), []);
  const result = await apple.searchMessages({ query: 'bring', chatGuid: GROUP, limit: 1 });
  assert.deepEqual([guids(result), result.nextOffset, result.scanned, result.complete], [[12], 1, 3, true]);
  assert.deepEqual(guids(await apple.searchMessages({ query: 'bring', handle: '+15550100001' })), [12]);
});

test('search: stops after 40,000 rows and says so', async () => {
  const { apple: big, paths } = setup(after);
  const start = BigInt(FIXTURE_NOW.getTime() - Date.UTC(2001, 0, 1)) * 1_000_000n;
  execFileSync('/usr/bin/sqlite3', [paths.messagesDb, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 41000)
    INSERT INTO message (guid, text, handle_id, service, date) SELECT 'BULK-' || i, 'filler ' || i, 1, 'iMessage', ${start} + i FROM n;
    INSERT INTO chat_message_join SELECT 1, ROWID, date FROM message WHERE guid LIKE 'BULK-%';`]);
  const old = await big.searchMessages({ query: 'Lunch on Friday' });
  assert.deepEqual([old.data.length, old.scanned, old.complete], [0, 40_000, false]);
  const narrowed = await big.searchMessages({ query: 'Lunch on Friday', until: ago(0) });
  assert.deepEqual([narrowed.data.length, narrowed.complete], [1, true]);
  const early = await big.searchMessages({ query: 'filler', limit: 10 });
  assert.deepEqual([early.data.length, early.scanned, early.complete], [10, 2000, true]);
});

test('chats by person and by id', async () => {
  const chats = await apple.chatsForHandles(['5550100001']);
  assert.deepEqual(chats.map((row) => row.guid), [ALEX, GROUP]);
  assert.deepEqual(await apple.chatsForHandles([]), []);
  assert.equal((await apple.getChat(GROUP)).displayName, 'Camping Trip');
  assert.equal(await apple.getChat('nothing'), null);
});

test('delivery states', async () => {
  const state = async (id) => (await apple.getStatus(`MSG-00${id}`));
  assert.deepEqual(await state('02'), { state: 'read', dateDelivered: ago(590), dateRead: ago(580) });
  assert.deepEqual(await state('11'), { state: 'delivered', dateDelivered: ago(290) });
  assert.deepEqual(await state('15'), { state: 'submitted' });
  assert.deepEqual(await state('16'), { state: 'failed', error: 22 });
  assert.deepEqual(await state('18'), { state: 'pending' });
  assert.equal(await apple.getStatus('nothing'), null);
});

test('older macOS layout gives the same answers', async () => {
  const chats = await legacy.listConversations();
  assert.deepEqual(chats.data.map((row) => row.guid), [GROUP, ALEX, 'SMS;-;+15550100003', 'iMessage;-;kim@example.com']);
  assert.equal(chats.data[0].lastMessage.text, 'I bring food');
  const result = await legacy.listMessages({ chatGuid: ALEX });
  assert.deepEqual(guids(result), [9, 8, 7, 5, 4, 3, 2, 1]);
  assert.equal(result.data.some((row) => row.edited), false);
  assert.equal(result.data[2].attachments, 1); // Only "has attachments" is known.
  // This row stores its date in seconds.
  assert.equal((await legacy.listMessages({ handle: 'kim@example.com' })).data[1].date, ago(2000));
});
