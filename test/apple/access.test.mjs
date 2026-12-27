import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createApple } from '../../src/apple/index.mjs';
import { code, setup } from './helpers.mjs';

// Name and hash of every database, and of a write-ahead log if it has content.
// The "-shm" file is only SQLite's lock table; readers of a live database use it.
function fingerprint(dir) {
  return readdirSync(dir, { recursive: true }).map(String).sort()
    .filter((name) => !name.endsWith('-shm') && statSync(join(dir, name)).isFile())
    .map((name) => [name, readFileSync(join(dir, name))])
    .filter(([name, data]) => !(name.endsWith('-wal') && data.length === 0))
    .map(([name, data]) => `${name} ${createHash('sha256').update(data).digest('hex')}`);
}

test('reading leaves every database byte for byte the same', async () => {
  const { dir, apple } = setup(after);
  const before = fingerprint(dir);
  assert.equal(before.length > 8, true);
  await apple.check();
  await apple.listConversations();
  await apple.listMessages();
  await apple.searchMessages({ query: "'; DROP TABLE message; --" });
  await apple.chatsForHandles(['+15550100001']);
  await apple.getChat("'; DELETE FROM chat; --");
  await apple.getStatus('MSG-0001');
  await apple.findSent({ afterRowId: 0, text: 'Thanks', to: '+15550100003' });
  await apple.listContacts({ query: 'a', full: true });
  await apple.listNoteFolders();
  await apple.listNotes({ folderId: "'; DROP TABLE ZICNOTEDATA; --" });
  await apple.searchNotes({ query: 'tent' });
  await apple.getNote('NOTE-BREAD');
  await apple.listReminderLists();
  await apple.listReminders({ full: true });
  assert.deepEqual(fingerprint(dir), before);
});

test('check: all good', async () => {
  const { apple } = setup(after);
  assert.deepEqual(await apple.check(), { messages: { ok: true }, contacts: { ok: true }, notes: { ok: true }, reminders: { ok: true } });
});

test('check: nothing there', async () => {
  const { dir } = setup(after);
  const result = await createApple({ home: join(dir, 'nobody') }).check();
  for (const app of Object.values(result)) assert.deepEqual([app.ok, app.code], [false, 'unavailable']);
  assert.match(result.messages.message, /Open the Messages app once/);
});

test('no permission: every app names Full Disk Access', async () => {
  const { paths, apple } = setup(after);
  const locked = [paths.messagesDb, paths.addressBookDir, paths.notesDb, paths.remindersDir];
  locked.forEach((path) => chmodSync(path, 0o000));
  try {
    for (const app of Object.values(await apple.check())) {
      assert.equal(app.code, 'permission_denied');
      assert.match(app.message, /Full Disk Access/);
    }
    await assert.rejects(apple.listMessages(), code('permission_denied'));
  } finally {
    locked.forEach((path) => chmodSync(path, 0o755));
  }
});
