// Builds synthetic Apple databases for tests. All people, numbers and texts are
// invented. Dates count back from `now`, so the result is always the same.
//
//   const paths = buildFixtures(dir, { now, variant: 'modern' | 'legacy' });
//   const apple = createApple({ paths, region: 'US', osascriptBin: paths.osascriptBin });
//
// 'legacy' leaves out columns and tables that older macOS versions do not have.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
export const FIXTURE_NOW = new Date('2026-01-15T12:00:00.000Z');

export const text = (value) => (value === null ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`);
const blob = (buffer) => (buffer === null ? 'NULL' : `X'${buffer.toString('hex')}'`);

function runSql(path, sql) {
  execFileSync('/usr/bin/sqlite3', ['-batch', '-init', '/dev/null', '-bail', path], { input: sql, stdio: ['pipe', 'ignore', 'inherit'] });
}

function insert(table, rows) {
  return rows.map((row) => `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')});`).join('\n');
}

// An NSAttributedString as NSArchiver writes it, up to the end of the text.
export function typedstream(value, { mutable = false } = {}) {
  const bytes = Buffer.from(value, 'utf8');
  let length;
  if (bytes.length < 0x80) length = Buffer.from([bytes.length]);
  else if (bytes.length < 0x10000) {
    length = Buffer.alloc(3, 0x81);
    length.writeUInt16LE(bytes.length, 1);
  } else {
    length = Buffer.alloc(5, 0x82);
    length.writeUInt32LE(bytes.length, 1);
  }
  const stringClass = mutable
    ? '\x84\x84\x84\x0fNSMutableString\x01\x84\x84\x08NSString\x01\x95\x84\x01+'
    : '\x84\x84\x84\x08NSString\x01\x94\x84\x01+';
  return Buffer.concat([
    Buffer.from(`\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92${stringClass}`, 'latin1'),
    length, bytes,
    Buffer.from('\x86\x84\x02iI\x01\x05\x92\x84\x84\x84\x0cNSDictionary\x00\x94\x84\x01i\x00\x86\x86', 'latin1'),
  ]);
}

function varint(value) {
  const bytes = [];
  for (; value > 0x7f; value = Math.floor(value / 128)) bytes.push((value % 128) | 0x80);
  return Buffer.from([...bytes, value]);
}
const lengthField = (number, data) => Buffer.concat([varint(number * 8 + 2), varint(data.length), data]);
const numberField = (number, value) => Buffer.concat([varint(number * 8), varint(value)]);

// A note body: gzip(protobuf), with other fields around the text as in real ones.
export function noteBody(value) {
  const note = Buffer.concat([lengthField(2, Buffer.from(value, 'utf8')), lengthField(5, numberField(1, 3))]);
  const document = Buffer.concat([numberField(1, 0), numberField(2, 300), lengthField(3, note)]);
  return gzipSync(Buffer.concat([numberField(1, 0), lengthField(2, document)]));
}

function buildMessages(path, now, legacy) {
  const MINUTE = 60_000;
  // Nanoseconds as text: too large for a JavaScript number.
  const ns = (minutesAgo) => (minutesAgo === null ? '0' : `${BigInt(now - minutesAgo * MINUTE - APPLE_EPOCH_MS) * 1_000_000n}`);
  const messages = [];
  const joins = [];
  const attachments = [];
  function add(chat, handle, minutesAgo, value, extra = {}) {
    const id = messages.length + 1;
    const { files = 0, ...columns } = extra;
    messages.push({
      ROWID: id, guid: text(`MSG-${String(id).padStart(4, '0')}`), text: text(value), attributedBody: 'NULL', handle_id: handle,
      service: text('iMessage'), date: ns(minutesAgo), date_read: 0, date_delivered: 0, is_from_me: 0, is_sent: 0, is_delivered: 1,
      error: 0, item_type: 0, associated_message_type: 0, cache_has_attachments: files > 0 ? 1 : 0,
      ...(!legacy && { date_edited: 0, date_retracted: 0 }),
      ...columns,
    });
    joins.push({ chat_id: chat, message_id: id, ...(!legacy && { message_date: ns(minutesAgo) }) });
    for (let n = 0; n < files; n += 1) attachments.push({ message_id: id, attachment_id: attachments.length + 1 });
  }
  const own = { is_from_me: 1, is_sent: 1 };

  // Chat 1: one-to-one with Alex. Handle 5 is the same number for SMS.
  add(1, 1, 600, 'Lunch on Friday?', { date_read: ns(599) });                                             // 1
  add(1, 1, 590, 'Yes, at noon', { ...own, date_delivered: ns(590), date_read: ns(580) });                // 2
  add(1, 1, 500, null, { attributedBody: blob(typedstream('The door code is only in the blob 🔑')) });    // 3
  add(1, 1, 495, 'Loved “Yes, at noon”', { associated_message_type: 2000 });                             // 4
  add(1, 1, 490, 'See you at 1 pm', { ...own, ...(!legacy && { date_edited: ns(489) }) });                // 5, edited
  if (!legacy) add(1, 1, 480, 'This one was unsent', { date_retracted: ns(479) });                        // 6
  else add(1, 1, 480, null);                                                                              // 6, empty row
  add(1, 1, 470, '\uFFFC', { files: 2 });                                                                 // 7, two photos
  add(1, 1, 460, "It's 100% \"done\" 🎉\nnext_step: C:\\temp");                                           // 8
  add(1, 1, 450, 'Removed a heart from “Yes, at noon”', { associated_message_type: 3000 });               // 9
  // Chat 2: a group with Alex and Sam.
  add(2, 2, 300, 'Who brings the tent?');                                                                 // 10
  add(2, 0, 290, 'I bring the tent', { ...own, date_delivered: ns(290), is_delivered: 1 });               // 11
  add(2, 1, 280, 'I bring food');                                                                         // 12
  add(2, 2, 270, null, { item_type: 2 });                                                                 // 13, group renamed
  // Chat 3: SMS with a number that is not in Contacts.
  add(3, 3, 1000, 'Your parcel arrives tomorrow', { service: text('SMS') });                              // 14
  add(3, 3, 990, 'Thanks', { ...own, service: text('SMS'), is_delivered: 0 });                            // 15, submitted
  add(3, 3, 980, 'Did you get this?', { ...own, service: text('SMS'), is_sent: 0, is_delivered: 0, error: 22 }); // 16, failed
  // Chat 4: an email address.
  add(4, 4, 2000, 'Hello from email');                                                                    // 17
  add(4, 4, 1990, 'Still on its way', { ...own, is_sent: 0, is_delivered: 0 });                           // 18, pending
  if (legacy) messages[16].date = String(Math.floor((now - 2000 * MINUTE - APPLE_EPOCH_MS) / 1000));      // stored in seconds

  runSql(path, `
    PRAGMA journal_mode = WAL;
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, attributedBody BLOB,
      handle_id INTEGER DEFAULT 0, service TEXT, date INTEGER, date_read INTEGER, date_delivered INTEGER, is_from_me INTEGER DEFAULT 0,
      is_sent INTEGER DEFAULT 0, is_delivered INTEGER DEFAULT 0, error INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0,
      associated_message_type INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0
      ${legacy ? '' : ', date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0'});
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT NOT NULL);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, style INTEGER, chat_identifier TEXT,
      service_name TEXT, display_name TEXT);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER ${legacy ? '' : ', message_date INTEGER DEFAULT 0'},
      PRIMARY KEY (chat_id, message_id));
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    ${legacy ? '' : 'CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER, UNIQUE (message_id, attachment_id));'}
    BEGIN;
    ${insert('handle', [
    { ROWID: 1, id: text('+15550100001'), service: text('iMessage') },
    { ROWID: 2, id: text('+15550100002'), service: text('iMessage') },
    { ROWID: 3, id: text('+15550100003'), service: text('SMS') },
    { ROWID: 4, id: text('Kim@Example.com'), service: text('iMessage') },
    { ROWID: 5, id: text('+15550100001'), service: text('SMS') },
  ])}
    ${insert('chat', [
    { ROWID: 1, guid: text('iMessage;-;+15550100001'), style: 45, chat_identifier: text('+15550100001'), service_name: text('iMessage'), display_name: text('') },
    { ROWID: 2, guid: text('iMessage;+;chat100200300'), style: 43, chat_identifier: text('chat100200300'), service_name: text('iMessage'), display_name: text('Camping Trip') },
    { ROWID: 3, guid: text('SMS;-;+15550100003'), style: 45, chat_identifier: text('+15550100003'), service_name: text('SMS'), display_name: 'NULL' },
    { ROWID: 4, guid: text('iMessage;-;kim@example.com'), style: 45, chat_identifier: text('kim@example.com'), service_name: text('iMessage'), display_name: 'NULL' },
    { ROWID: 5, guid: text('iMessage;-;+15550100099'), style: 45, chat_identifier: text('+15550100099'), service_name: text('iMessage'), display_name: 'NULL' },
  ])}
    ${insert('chat_handle_join', [[1, 1], [2, 1], [2, 2], [3, 3], [4, 4]].map(([chat_id, handle_id]) => ({ chat_id, handle_id })))}
    ${insert('message', messages)}
    ${insert('chat_message_join', joins)}
    ${legacy ? '' : insert('message_attachment_join', attachments)}
    COMMIT;`);
}

const coreDate = (iso) => (iso === null ? 'NULL' : String((new Date(iso).getTime() - APPLE_EPOCH_MS) / 1000));
const PRIMARY_KEYS = 'CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER PRIMARY KEY, Z_NAME VARCHAR, Z_SUPER INTEGER, Z_MAX INTEGER);';
const entities = (names) => insert('Z_PRIMARYKEY', Object.entries(names).map(([name, ent]) => ({ Z_ENT: ent, Z_NAME: text(name), Z_SUPER: 0, Z_MAX: 0 })));

function buildAddressBook(path, people) {
  const rows = { ZABCDRECORD: [], ZABCDPHONENUMBER: [], ZABCDEMAILADDRESS: [], ZABCDPOSTALADDRESS: [], ZABCDURLADDRESS: [], ZABCDNOTE: [] };
  people.forEach(({ id, entity = 22, columns = {}, birthday = null, phones = [], emails = [], address, url, note }, index) => {
    const pk = index + 1;
    const names = Object.fromEntries(Object.entries(columns).map(([name, value]) => [name, text(value)]));
    rows.ZABCDRECORD.push({ Z_PK: pk, Z_ENT: entity, ZUNIQUEID: text(id), ZBIRTHDAY: coreDate(birthday), ...names });
    phones.forEach(([label, value], order) => rows.ZABCDPHONENUMBER.push({ ZOWNER: pk, ZORDERINGINDEX: order, ZLABEL: text(label), ZFULLNUMBER: text(value) }));
    emails.forEach(([label, value], order) => rows.ZABCDEMAILADDRESS.push({ ZOWNER: pk, ZORDERINGINDEX: order, ZLABEL: text(label), ZADDRESS: text(value) }));
    if (address) {
      rows.ZABCDPOSTALADDRESS.push({
        ZOWNER: pk, ZLABEL: text('_$!<Home>!$_'), ZSTREET: text(address[0]), ZCITY: text(address[1]), ZSTATE: text(address[2]),
        ZZIPCODE: text(address[3]), ZCOUNTRYNAME: text(address[4]),
      });
    }
    if (url) rows.ZABCDURLADDRESS.push({ ZOWNER: pk, ZLABEL: text('_$!<HomePage>!$_'), ZURL: text(url) });
    if (note) rows.ZABCDNOTE.push({ ZCONTACT: pk, ZTEXT: text(note) });
  });
  runSql(path, `
    ${PRIMARY_KEYS}
    CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZUNIQUEID VARCHAR, ZFIRSTNAME VARCHAR, ZLASTNAME VARCHAR,
      ZMIDDLENAME VARCHAR, ZNICKNAME VARCHAR, ZORGANIZATION VARCHAR, ZJOBTITLE VARCHAR, ZDEPARTMENT VARCHAR, ZBIRTHDAY TIMESTAMP, ZNAME VARCHAR);
    CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZORDERINGINDEX INTEGER, ZLABEL VARCHAR, ZFULLNUMBER VARCHAR);
    CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZORDERINGINDEX INTEGER, ZLABEL VARCHAR, ZADDRESS VARCHAR);
    CREATE TABLE ZABCDPOSTALADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZORDERINGINDEX INTEGER, ZLABEL VARCHAR, ZSTREET VARCHAR,
      ZCITY VARCHAR, ZSTATE VARCHAR, ZZIPCODE VARCHAR, ZCOUNTRYNAME VARCHAR);
    CREATE TABLE ZABCDURLADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZORDERINGINDEX INTEGER, ZLABEL VARCHAR, ZURL VARCHAR);
    CREATE TABLE ZABCDNOTE (Z_PK INTEGER PRIMARY KEY, ZCONTACT INTEGER, ZTEXT VARCHAR);
    ${entities({ ABCDContact: 22, ABCDGroup: 19 })}
    ${Object.entries(rows).map(([table, list]) => insert(table, list)).join('\n')}`);
}

function buildContacts(dir) {
  const alex = { id: 'ALEX-0001:ABPerson', columns: { ZFIRSTNAME: 'Alex', ZLASTNAME: 'Example', ZMIDDLENAME: 'Quinn', ZNICKNAME: 'Lex', ZJOBTITLE: 'Baker', ZDEPARTMENT: 'Bread' } };
  for (const source of ['SOURCE-A', 'SOURCE-B']) mkdirSync(join(dir, 'Sources', source), { recursive: true });
  buildAddressBook(join(dir, 'AddressBook-v22.abcddb'), []);
  buildAddressBook(join(dir, 'Sources/SOURCE-A/AddressBook-v22.abcddb'), [
    {
      ...alex, birthday: '1604-03-05T12:00:00Z', phones: [['_$!<Mobile>!$_', '(555) 010-0001']], emails: [['_$!<Work>!$_', 'Alex@example.com']],
      address: ['1 Test Street', 'Sampletown', 'CA', '90000', 'United States'], url: 'https://example.com', note: 'Likes rye bread',
    },
    { id: 'SAM-0002:ABPerson', birthday: '1990-07-01T12:00:00Z', columns: { ZFIRSTNAME: 'Sam', ZLASTNAME: "O'Sample" }, phones: [['Boat phone', '+1 555 010 0002']] },
    { id: 'GROUP-0003:ABGroup', entity: 19, columns: { ZNAME: 'Friends' } },
  ]);
  buildAddressBook(join(dir, 'Sources/SOURCE-B/AddressBook-v22.abcddb'), [
    { ...alex, phones: [['_$!<Mobile>!$_', '+15550100001'], ['_$!<Home>!$_', '+15550100011']] },
    { id: 'SHOP-0004:ABPerson', columns: { ZORGANIZATION: 'Example Bike Shop' }, phones: [['_$!<Main>!$_', '555-010-0004']] },
    { id: 'KIM-0005:ABPerson', birthday: '1985-02-03T17:30:00Z', columns: { ZFIRSTNAME: 'Kim' }, emails: [['_$!<Home>!$_', 'kim@example.com']] },
  ]);
}

function buildNotes(path, now, legacy) {
  const daysAgo = (days) => coreDate(new Date(now - days * 86_400_000));
  const folder = (pk, id, title, type = 0, deleted = 0) => ({
    Z_PK: pk, Z_ENT: 15, ZIDENTIFIER: text(id), ZTITLE2: text(title), ZFOLDERTYPE: type, ZMARKEDFORDELETION: deleted,
  });
  const bodies = [];
  const note = (pk, id, title, snippet, folderPk, days, body, extra = {}) => {
    if (body !== null) bodies.push({ Z_PK: pk + 100, ZNOTE: pk, ZDATA: blob(body) });
    return {
      Z_PK: pk, Z_ENT: 12, ZIDENTIFIER: text(id), ZTITLE1: text(title), ZSNIPPET: text(snippet), ZFOLDER: folderPk,
      ZMODIFICATIONDATE1: daysAgo(days), [legacy ? 'ZCREATIONDATE1' : 'ZCREATIONDATE3']: daysAgo(days + 10),
      ZMARKEDFORDELETION: 0, ZISPASSWORDPROTECTED: 0, ZISPINNED: 0, ZNOTEDATA: body === null ? 'NULL' : pk + 100, ...extra,
    };
  };
  const rows = [
    folder(1, 'FOLDER-NOTES', 'Notes'), folder(2, 'FOLDER-RECIPES', 'Recipes'), folder(3, 'FOLDER-TRASH', 'Recently Deleted', 1),
    folder(4, 'FOLDER-OLD', 'Deleted folder', 0, 1),
    note(10, 'NOTE-BREAD', 'Rye bread', '500 g flour', 2, 1, noteBody('Rye bread\n500 g flour\nBake at 230 degrees 🍞\nSecret step: 100% patience, it\'s "slow"'), { ZISPINNED: 1 }),
    note(11, 'NOTE-PACKING', 'Packing list', 'Tent, stove', 1, 2, noteBody('Packing list\nTent, stove\n\uFFFCHead lamp')),
    note(12, 'NOTE-LOCKED', 'Private things', '', 1, 3, Buffer.from('not readable'), { ZISPASSWORDPROTECTED: 1 }),
    note(13, 'NOTE-TRASHED', 'Old tent list', 'Tent', 3, 4, noteBody('Old tent list')),
    note(14, 'NOTE-DELETED', 'Gone', 'Tent', 1, 5, noteBody('Gone'), { ZMARKEDFORDELETION: 1 }),
    note(15, 'NOTE-LONG', 'Long note', 'Long', 1, 6, noteBody(`Long note\n${'x'.repeat(120_000)}`)),
    note(16, 'NOTE-BROKEN', 'Unknown layout', 'New', 1, 7, Buffer.from('not gzip')),
    note(17, 'NOTE-EMPTY', 'Empty', null, 1, 8, null),
  ];
  runSql(path, `
    PRAGMA journal_mode = WAL;
    ${PRIMARY_KEYS}
    CREATE TABLE ZICCLOUDSYNCINGOBJECT (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZIDENTIFIER VARCHAR, ZTITLE1 VARCHAR,
      ZTITLE2 VARCHAR, ZSNIPPET VARCHAR, ZFOLDER INTEGER, ZFOLDERTYPE INTEGER, ZMODIFICATIONDATE1 TIMESTAMP, ZCREATIONDATE1 TIMESTAMP,
      ${legacy ? '' : 'ZCREATIONDATE3 TIMESTAMP,'} ZISPINNED INTEGER, ZMARKEDFORDELETION INTEGER, ZISPASSWORDPROTECTED INTEGER, ZNOTEDATA INTEGER);
    CREATE TABLE ZICNOTEDATA (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZNOTE INTEGER, ZDATA BLOB);
    ${entities({ ICNote: 12, ICFolder: 15, ICAccount: 14 })}
    ${insert('ZICCLOUDSYNCINGOBJECT', rows)}
    ${insert('ZICNOTEDATA', bodies)}`);
}

function buildReminderStore(path, now, legacy, lists, reminders) {
  const inDays = (days) => (days === null || days === undefined ? 'NULL' : coreDate(new Date(now + days * 86_400_000)));
  runSql(path, `
    PRAGMA journal_mode = WAL;
    ${PRIMARY_KEYS}
    CREATE TABLE ZREMCDBASELIST (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZNAME VARCHAR, ZMARKEDFORDELETION INTEGER, ZCKIDENTIFIER VARCHAR);
    CREATE TABLE ZREMCDREMINDER (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZTITLE VARCHAR, ZCOMPLETED INTEGER, ZCOMPLETIONDATE TIMESTAMP,
      ZDUEDATE TIMESTAMP, ZALLDAY INTEGER, ZPRIORITY INTEGER, ${legacy ? '' : 'ZFLAGGED INTEGER,'} ZNOTES VARCHAR, ZLIST INTEGER,
      ZMARKEDFORDELETION INTEGER, ZCKIDENTIFIER VARCHAR, ZCREATIONDATE TIMESTAMP, ZLASTMODIFIEDDATE TIMESTAMP);
    ${entities({ REMCDReminder: 30, REMCDList: 6, REMCDSmartList: 7 })}
    ${insert('ZREMCDBASELIST', lists.map(([pk, id, name, entity = 6]) => ({ Z_PK: pk, Z_ENT: entity, ZNAME: text(name), ZMARKEDFORDELETION: 0, ZCKIDENTIFIER: text(id) })))}
    ${insert('ZREMCDREMINDER', reminders.map((item, index) => ({
    Z_PK: index + 1, Z_ENT: 30, ZTITLE: text(item.title), ZCOMPLETED: item.done === undefined ? 0 : 1, ZCOMPLETIONDATE: inDays(item.done),
    ZDUEDATE: inDays(item.due), ZALLDAY: item.allDay ? 1 : 0, ZPRIORITY: item.priority ?? 0, ...(!legacy && { ZFLAGGED: item.flagged ? 1 : 0 }),
    ZNOTES: text(item.notes ?? null), ZLIST: item.list, ZMARKEDFORDELETION: item.deleted ? 1 : 0, ZCKIDENTIFIER: text(item.id),
    ZCREATIONDATE: inDays(-20), ZLASTMODIFIEDDATE: inDays(-10),
  })))}`);
}

function buildReminders(dir, now, legacy) {
  buildReminderStore(join(dir, 'Data-AAAA.sqlite'), now, legacy, [[1, 'LIST-HOME', 'Home'], [2, 'LIST-SMART', 'Smart', 7]], [
    { id: 'REM-PLANTS', title: 'Water plants', list: 1 },
    { id: 'REM-RENT', title: 'Pay rent', list: 1, due: 3, priority: 1, flagged: true, notes: 'By bank transfer' },
    { id: 'REM-DONE', title: 'Buy stamps', list: 1, due: -5, done: -4 },
    { id: 'REM-DELETED', title: 'Deleted reminder', list: 1, due: 1, deleted: true },
  ]);
  buildReminderStore(join(dir, 'Data-local.sqlite'), now, legacy, [[1, 'LIST-WORK', 'Work']], [
    { id: 'REM-REPORT', title: 'Send report', list: 1, due: 1, allDay: true },
  ]);
  runSql(join(dir, 'Data-empty.sqlite'), 'CREATE TABLE other (x);');
}

// The fake `osascript`. It sends nothing. See the top of fake-osascript.mjs.
function writeFakeOsascript(dir) {
  const source = fileURLToPath(new URL('./fake-osascript.mjs', import.meta.url));
  const path = join(dir, 'fake-osascript.sh');
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${source}" "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

export function buildFixtures(dir, { now = FIXTURE_NOW, variant = 'modern' } = {}) {
  const legacy = variant === 'legacy';
  const nowMs = new Date(now).getTime();
  const paths = {
    messagesDb: join(dir, 'chat.db'),
    addressBookDir: join(dir, 'AddressBook'),
    notesDb: join(dir, 'NoteStore.sqlite'),
    remindersDir: join(dir, 'Reminders'),
  };
  mkdirSync(paths.addressBookDir, { recursive: true });
  mkdirSync(paths.remindersDir, { recursive: true });
  buildMessages(paths.messagesDb, nowMs, legacy);
  buildContacts(paths.addressBookDir);
  buildNotes(paths.notesDb, nowMs, legacy);
  buildReminders(paths.remindersDir, nowMs, legacy);
  return { ...paths, osascriptBin: writeFakeOsascript(dir) };
}
