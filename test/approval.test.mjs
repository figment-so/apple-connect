// What the owner sees before a message goes out, and what is kept of it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newServer } from './helpers.mjs';

const NAMES = { '+15550100001': 'Alex <Example>', '+15550100002': 'Sam Sample' };
const apple = {
  nameIndex: async () => ({ lookupExact: (address) => NAMES[address] ?? null }),
  getChat: async (guid) => ({
    'group-1': { isGroup: true, displayName: 'Mom', participants: ['+15550100001', '+15550100066'] },
    'person-1': { isGroup: false, displayName: null, participants: ['+15550100001'] },
  }[guid] ?? null),
};
const toLine = (page) => /class="to">(.*?)<\/div>/s.exec(page)[1].replace(/<br>/g, '\n').replace(/<[^>]*>/g, '');

test('the page tells a group from a person, with names and numbers', async () => {
  const server = newServer({ apple });
  const bot = await server.connect();
  const shown = async (target, idempotencyKey) => {
    const { approvalUrl } = await bot.tool('figment_send_message', { ...target, text: 'hello', idempotencyKey });
    return toLine((await server.request('GET', server.pathOf(approvalUrl))).body);
  };
  assert.equal(await shown({ chatGuid: 'group-1' }, 'a'), 'To Mom\nGroup, 2 people:\nAlex &lt;Example&gt; +15550100001\n+15550100066');
  assert.equal(await shown({ chatGuid: 'person-1' }, 'b'), 'To Alex &lt;Example&gt; +15550100001');
  assert.equal(await shown({ to: '+15550100002' }, 'c'), 'To Sam Sample +15550100002');
  assert.equal(await shown({ to: 'new@example.com' }, 'd'), 'To new@example.com');
});

test('a bot without Contacts access cannot read names on the approval page; the owner can', async () => {
  const server = newServer({ apple });
  const bot = await server.connect({ services: ['messages'] });
  const { approvalUrl } = await bot.tool('figment_send_message', { to: '+15550100002', text: 'hello', idempotencyKey: 'a' });
  assert.equal(toLine((await server.request('GET', server.pathOf(approvalUrl))).body), 'To +15550100002');
  assert.equal(toLine((await server.request('GET', server.pathOf(approvalUrl), { headers: { cookie: bot.cookie } })).body), 'To Sam Sample +15550100002');
});

test('the text of a message that nobody approved is gone when the request ends', async () => {
  const server = newServer({ apple });
  const bot = await server.connect();
  await bot.tool('figment_send_message', { to: '+15550100002', text: 'PRIVATE-TEXT', idempotencyKey: 'a' });
  assert.match(server.onDisk(), /PRIVATE-TEXT/);
  server.time.now += 11 * 60_000;
  await server.register(); // any save, by anyone
  assert.doesNotMatch(server.onDisk(), /PRIVATE-TEXT|Sam Sample/);
  assert.equal((await bot.tool('figment_get_send_status', { idempotencyKey: 'a' })).state, 'expired');
});

test('the text goes also when nothing else happens on the Mac', async () => {
  const server = newServer({ apple });
  const bot = await server.connect();
  await bot.tool('figment_send_message', { to: '+15550100002', text: 'PRIVATE-TEXT', idempotencyKey: 'a' });
  server.time.now += 11 * 60_000;
  server.store.sweep(); // the server does this each minute
  assert.doesNotMatch(server.onDisk(), /PRIVATE-TEXT/);
});

test('a bot can have 10 open approval requests, also when it asks for all at once', async () => {
  const server = newServer({ apple });
  const bot = await server.connect();
  const ask = (index) => bot.tool('figment_send_message', { to: '+15550100002', text: `hello ${index}`, idempotencyKey: `k${index}` });
  const answers = await Promise.all(Array.from({ length: 14 }, (_, index) => ask(index)));
  assert.equal(answers.filter((answer) => answer.state === 'approval_required').length, 10);
  assert.equal(answers.filter((answer) => answer.error === 'too_many_open').length, 4);
  server.time.now += 11 * 60_000;
  assert.equal((await bot.tool('figment_send_message', { to: '+15550100002', text: 'later', idempotencyKey: 'k99' })).state, 'approval_required');
});

test('the log does not say who gets a message', async () => {
  const server = newServer({ apple });
  const bot = await server.connect({ sendMode: 'auto' });
  await bot.tool('figment_send_message', { to: '+15550100002', text: 'PRIVATE-TEXT', idempotencyKey: 'a' });
  assert.equal(server.sent.length, 1);
  assert.ok(server.lines.some((line) => line === 'message from Test Bot: submitted'), server.lines.join('\n'));
  assert.doesNotMatch(server.lines.join('\n'), /5550100002|Sam|PRIVATE/);
});

test('the page is made from the conversation that the text goes to, and says SMS', async () => {
  const sms = { guid: 'SMS;-;+15550100002', isGroup: false, service: 'SMS', chatIdentifier: '+15550100002', participants: ['+15550100002'] };
  const server = newServer({ apple: { ...apple, chatsWithExactly: async (person) => (person === '+15550100002' ? [sms] : []), getChat: async (guid) => (guid === sms.guid ? sms : null) } });
  const bot = await server.connect();
  const asked = await bot.tool('figment_send_message', { to: '+15550100002', text: 'hello', idempotencyKey: 'sms' });
  assert.equal(asked.chatGuid, sms.guid);
  const page = String((await server.request('GET', server.pathOf(asked.approvalUrl))).body);
  assert.match(page, /\+15550100002/);
  assert.match(page, /Goes as SMS, not iMessage/);
});

test('a message that Messages marks "Not Delivered" says so, with what to check', async () => {
  const server = newServer({ apple: { ...apple, findSent: async () => ({ guid: 'm-1', chatGuid: 'person-1', state: 'failed' }) } });
  const bot = await server.connect({ sendMode: 'auto' });
  const result = await bot.tool('figment_send_message', { to: '+15550100002', text: 'hello', idempotencyKey: 'nd' });
  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'not_delivered');
  assert.match(result.hint, /signed in/);
});

test('a send is on disk before the first wait', async () => {
  let release;
  const server = newServer({ apple: { ...apple, getChat: () => new Promise((resolve) => { release = () => resolve({ isGroup: false, participants: ['+15550100001'] }); }) } });
  const bot = await server.connect({ sendMode: 'auto' });
  const sending = bot.tool('figment_send_message', { chatGuid: 'person-1', text: 'hello', idempotencyKey: 'only-once' });
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  assert.match(server.onDisk(), /only-once/);
  release();
  assert.equal((await sending).state, 'submitted');
});
