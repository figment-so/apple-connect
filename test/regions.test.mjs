// A number without a country code is another person in another country. These tests say who gets the message
// on a Mac in Italy, India, the UK, the US and an unknown region. All people and numbers are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApple, normalizeRecipient } from '../src/apple/index.mjs';
import * as util from '../src/apple/util.mjs';
import { buildFixtures, text } from './fixtures/build.mjs';
import { newDir, newServer } from './helpers.mjs';

const sql = (file, input) => execFileSync('/usr/bin/sqlite3', ['-bail', file], { input });

// A Mac with one contact (Alex Example, saved as `saved`) and one-to-one conversations with `chats`.
async function mac({ region, saved, chats = [], sendMode }) {
  const dir = newDir();
  const paths = buildFixtures(dir, { now: new Date() });
  sql(paths.messagesDb, `DELETE FROM chat_handle_join; DELETE FROM chat_message_join; DELETE FROM chat; DELETE FROM handle;
    ${chats.map((id, index) => `INSERT INTO handle (ROWID, id, service) VALUES (${index + 1}, ${text(id)}, 'iMessage');
      INSERT INTO chat (ROWID, guid, style, chat_identifier, service_name) VALUES (${index + 1}, ${text(`iMessage;-;${id}`)}, 45, ${text(id)}, 'iMessage');
      INSERT INTO chat_handle_join VALUES (${index + 1}, ${index + 1});
      INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (${index + 1}, ${index + 1}, ${index + 1});`).join('\n')}`);
  if (saved) {
    for (const name of readdirSync(paths.addressBookDir, { recursive: true }).filter((file) => file.endsWith('.abcddb'))) {
      sql(join(paths.addressBookDir, name), `UPDATE ZABCDPHONENUMBER SET ZFULLNUMBER = ${text(saved)} WHERE ZFULLNUMBER LIKE '%010%0001';`);
    }
  }
  const real = createApple({ paths, region, osascriptBin: paths.osascriptBin });
  const sent = [];
  const server = newServer({ apple: { ...real, sendText: async (message) => { sent.push(message); } } });
  const bot = await server.connect({ sendMode });
  const send = (to, key = 'k', more = {}) => bot.tool('figment_send_message', { to, text: 'hello', idempotencyKey: key, ...more });
  const page = async (asked) => String((await server.request('GET', server.pathOf(asked.approvalUrl), { headers: { cookie: bot.cookie } })).body);
  const toLine = async (asked) => /class="to">(.*?)<\/div>/s.exec(await page(asked))[1].replace(/<[^>]*>/g, '');
  const approve = async (asked) => server.post(server.pathOf(asked.approvalUrl), {
    csrf: /name="csrf" value="([^"]*)"/.exec(await page(asked))[1], decision: 'approve',
  }, { headers: { cookie: bot.cookie } });
  return { real, server, bot, sent, send, toLine, approve };
}
function refused(on, answer) {
  assert.equal(answer.error, 'invalid_recipient');
  assert.match(answer.message, /country code.*\+39 347 123 4567\. Nothing was sent\./);
  assert.deepEqual(on.sent, []);
  assert.deepEqual([on.server.store.state.sends, on.server.store.state.approvals], [{}, {}]);
}

for (const [region, local, full] of [
  ['IT', '347 123 4567', '+393471234567'],
  ['IN', '098765 43210', '+919876543210'],
  ['GB', '07700 900123', '+447700900123'],
]) {
  test(`${region}: a local number goes to the conversation with ${full}, and the page says so`, async () => {
    const on = await mac({ region, saved: local, chats: [full] });
    const { people, data } = await on.bot.tool('figment_find_person', { person: 'Alex' });
    assert.deepEqual([people[0].handles[0], data.map((row) => row.chatGuid)], [local, [`iMessage;-;${full}`]]);
    const asked = await on.send(people[0].handles[0]);
    assert.equal(asked.state, 'approval_required');
    assert.equal(await on.toLine(asked), `To Alex Example ${full}`);
    await on.approve(asked);
    assert.deepEqual(on.sent.map(({ chatGuid, to }) => [chatGuid, to]), [[`iMessage;-;${full}`, undefined]]);
  });

  test(`${region}: a local number without a conversation is refused`, async () => {
    // A US number that ends the same is another person.
    const on = await mac({ region, saved: local, chats: [`+1${local.replace(/\D/g, '').slice(-10)}`] });
    refused(on, await on.send(local));
    refused(on, await on.send(local, 'k', { service: 'SMS' }));
    // The refused key is free, and the full number works for a new person.
    const asked = await on.send(full);
    assert.equal(await on.toLine(asked), `To Alex Example ${full}`);
  });
}

test('IT: a US number with the same digits does not get the name of the contact', async () => {
  const on = await mac({ region: 'IT', saved: '347 123 4567', chats: ['+393471234567'] });
  assert.equal(await on.toLine(await on.send('+13471234567')), 'To +13471234567');
});

test('IT: a named service goes to the full number, and one key sends once', async () => {
  const on = await mac({ region: 'IT', chats: ['+393471234567'], sendMode: 'auto' });
  await Promise.all([1, 2, 3].map(() => on.send('347 123 4567', 'once', { service: 'SMS' })));
  assert.deepEqual(on.sent.map(({ to, service }) => [to, service]), [['+393471234567', 'SMS']]);
  assert.equal((await on.send('347 123 4567', 'once', { service: 'SMS' })).error, undefined);
  assert.equal(on.sent.length, 1);
});

test('US: a local number goes to +1, also to a new person', async () => {
  for (const [chats, target] of [[['+15550100001'], ['iMessage;-;+15550100001', undefined]], [[], [undefined, '+15550100001']]]) {
    const on = await mac({ region: 'US', chats });
    const asked = await on.send('(555) 010-0001');
    assert.equal(await on.toLine(asked), 'To Alex Example +15550100001');
    await on.approve(asked);
    assert.deepEqual(on.sent.map(({ chatGuid, to }) => [chatGuid, to]), [target]);
  }
  const on = await mac({ region: 'US' });
  refused(on, await on.send('0612345678'));
});

test('unknown region: only a number with its country code works', async () => {
  const on = await mac({ saved: '347 123 4567', chats: ['+393471234567', '+13471234567'] });
  refused(on, await on.send('347 123 4567'));
  assert.equal(await on.toLine(await on.send('+393471234567')), 'To +393471234567'); // no name: the contact can be anyone
  // Reading still finds what can be this person.
  assert.equal((await on.bot.tool('figment_find_person', { person: '347 123 4567' })).data.length, 2);
});

// Lists: a bot acts on the names that it reads, so a name is given only when the person is certain.
const listNames = async (on) => [
  (await on.bot.tool('figment_list_conversations', {})).contactNames, (await on.bot.tool('figment_list_messages', {})).contactNames,
];
for (const [region, saved, stranger, own] of [
  ['MX', '55 1234 5678', '+15512345678', '+525512345678'], // Mexico is not in the table: the local number is not certain
  ['US', '07700 900123', '+17700900123', '+447700900123'], // a UK number on a US Mac
  [undefined, '347 123 4567', '+13471234567', '+393471234567'],
]) {
  test(`${region ?? 'unknown region'}: a contact saved as ${saved} gives no name to a full number in the lists`, async () => {
    const on = await mac({ region, saved, chats: [stranger, own] });
    assert.deepEqual(await listNames(on), [{}, {}]);
  });
}

test('lists give the name when the region of the Mac makes the local number certain', async () => {
  const italy = await mac({ region: 'IT', saved: '347 123 4567', chats: ['+393471234567', '+13471234567'] });
  assert.deepEqual((await listNames(italy))[0], { '+393471234567': 'Alex Example' });
  const us = await mac({ region: 'US', saved: '(555) 010-0001', chats: ['+15550100001', '+445550100001'] });
  assert.deepEqual((await listNames(us))[0], { '+15550100001': 'Alex Example' });
});

test('a contact saved as "+44 (0)7700 900123" is the person with +447700900123', async () => {
  const on = await mac({ region: 'US', saved: '+44 (0)7700 900123', chats: ['+447700900123', '+4407700900123'], sendMode: 'auto' });
  assert.deepEqual((await listNames(on))[0], { '+447700900123': 'Alex Example' });
  await on.send('+44 (0)7700 900123');
  assert.deepEqual(on.sent.map(({ chatGuid }) => chatGuid), ['iMessage;-;+447700900123']);
});

test('fullNumber: certain, or null', () => {
  const cases = [
    ['+39 347 123 4567', undefined, '+393471234567'],
    ['+44 (0)7700 900123', undefined, '+447700900123'], ['+49 (0) 151 23456789', 'US', '+4915123456789'], ['0044 (0)7700 900123', undefined, '+447700900123'],
    ['+39 (0)6 1234 5678', undefined, '+390612345678'], ['+447 (0)700 900123', undefined, null], ['+44 (0)7700 (0)900123', undefined, null], ['(+39) 347 123 4567', 'US', '+393471234567'], ['0039 347 123 4567', undefined, '+393471234567'],
    ['(555) 010-0001', 'US', '+15550100001'], ['1 555 010 0001', 'CA', '+15550100001'], ['0612345678', 'US', null], ['25550100001', 'US', null],
    ['06 1234 5678', 'IT', '+390612345678'], ['347 123 4567', 'IT', '+393471234567'],
    ['07700 900123', 'GB', '+447700900123'], ['098765 43210', 'IN', '+919876543210'],
    ['347 123 4567', 'XX', null], ['347 123 4567', undefined, null], ['40404', 'GB', null], ['Kim', 'US', null], ['kim@example.com', 'IT', null], ['', 'IT', null],
  ];
  for (const [value, region, expected] of cases) assert.equal(util.fullNumber(value, region), expected, `${value} in ${region}`);
});

test('exactPerson: a local number of an unknown country is equal only to the same digits', () => {
  assert.equal(util.exactPerson('347 123 4567'), util.exactPerson('347-1234567'));
  assert.notEqual(util.exactPerson('347 123 4567'), util.exactPerson('+13471234567'));
  assert.notEqual(util.exactPerson('347 123 4567', 'IT'), util.exactPerson('+13471234567', 'IT'));
});

test('regionOf: the region of a macOS locale', () => {
  const cases = { en_US: 'US', it_IT: 'IT', 'en_IT@rg=itzzzz': 'IT', 'zh-Hans_CN': 'CN', 'en_GB@currency=EUR': 'GB', 'en_US@rg=itzzzz': undefined, en: undefined, es_419: undefined, '': undefined };
  for (const [locale, region] of Object.entries(cases)) assert.equal(util.regionOf(locale), region, locale);
});

test('a number that starts with +0 is no number', () => {
  assert.throws(() => normalizeRecipient('+0015550100001', 'US'), /country code/);
  assert.equal(normalizeRecipient('+1 (555) 010-0001', 'US'), '+15550100001');
});
