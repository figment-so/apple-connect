import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { normalizeRecipient } from '../../src/apple/index.mjs';
import { code, setup } from './helpers.mjs';

const { apple, dir, paths } = setup(after, { sendTimeoutMs: 1500 });
const ALEX = 'iMessage;-;+15550100001';
const log = join(dir, 'osascript.log');
const lastCall = () => {
  const args = JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1));
  const end = args.indexOf('--');
  return { script: args.slice(0, end).filter((arg) => arg !== '-e').join('\n'), values: args.slice(end + 1) };
};
process.env.FAKE_OSASCRIPT_LOG = log;
afterEach(() => {
  for (const name of ['APPEND_DB', 'FAIL', 'HANG']) delete process.env[`FAKE_OSASCRIPT_${name}`];
});

test('the text is an argument, never part of the script', async () => {
  const text = '-e "quit" & \'x\' $(id) 🎉\nline two';
  assert.deepEqual(await apple.sendText({ chatGuid: ALEX, text }), { ok: true });
  const { script, values } = lastCall();
  assert.deepEqual(values, [ALEX, text]);
  assert.match(script, /to chat id \(item 1 of argv\)/);
  assert.equal(script.includes('quit'), false);
});

test('a new person: recipient in standard form, account by service', async () => {
  await apple.sendText({ to: '(555) 010-0007', text: 'Hi' });
  assert.deepEqual(lastCall().values, ['+15550100007', 'Hi']);
  assert.match(lastCall().script, /service type is iMessage and enabled is true/);
  await apple.sendText({ to: '+15550100007', service: 'SMS', text: 'Hi' });
  assert.match(lastCall().script, /service type is SMS and enabled is true/);
});

test('a sent message is found again, by chat and by recipient', async () => {
  process.env.FAKE_OSASCRIPT_APPEND_DB = paths.messagesDb;
  const text = "It's sent 100% 🎉\nok";
  const before = await apple.maxRowId();
  assert.equal(await apple.findSent({ afterRowId: before, text, chatGuid: ALEX }), null);
  await apple.sendText({ chatGuid: ALEX, text });
  const sent = await apple.findSent({ afterRowId: before, text, chatGuid: ALEX });
  assert.deepEqual([sent.rowId, sent.chatGuid, sent.state], [before + 1, ALEX, 'submitted']);
  assert.equal((await apple.findSent({ afterRowId: before, text, to: '555-010-0001' })).guid, sent.guid);
  assert.equal(await apple.findSent({ afterRowId: before, text, to: '+15550100002' }), null);
  assert.equal(await apple.findSent({ afterRowId: before, text: 'other', chatGuid: ALEX }), null);
  assert.equal(await apple.findSent({ afterRowId: sent.rowId, text, chatGuid: ALEX }), null);

  await apple.sendText({ to: 'New@Example.com', text: 'First hello' });
  const first = await apple.findSent({ afterRowId: sent.rowId, text: 'First hello', to: 'new@example.com' });
  assert.equal(first.chatGuid, 'iMessage;-;new@example.com');
});

test('errors say what to do', async () => {
  process.env.FAKE_OSASCRIPT_FAIL = '1743';
  await assert.rejects(apple.sendText({ chatGuid: ALEX, text: 'x' }), (error) => code('permission_denied')(error) && /Automation/.test(error.message));
  process.env.FAKE_OSASCRIPT_FAIL = '1728';
  await assert.rejects(apple.sendText({ chatGuid: ALEX, text: 'x' }), (error) => code('send_failed')(error) && /-1728/.test(error.message));
  delete process.env.FAKE_OSASCRIPT_FAIL;
  process.env.FAKE_OSASCRIPT_HANG = '1';
  await assert.rejects(apple.sendText({ chatGuid: ALEX, text: 'x' }), (error) => code('timeout')(error) && /not known/.test(error.message));
});

test('the setup question to Messages sends nothing and says what to do', async () => {
  process.env.FAKE_OSASCRIPT_APPEND_DB = paths.messagesDb;
  const before = await apple.maxRowId();
  assert.deepEqual(await apple.checkSend(), { ok: true });
  assert.equal(await apple.maxRowId(), before);
  process.env.FAKE_OSASCRIPT_FAIL = '1743';
  await assert.rejects(apple.checkSend(), (error) => code('permission_denied')(error) && /Automation/.test(error.message));
  process.env.FAKE_OSASCRIPT_FAIL = '1728';
  await assert.rejects(apple.checkSend(), code('unavailable'));
  delete process.env.FAKE_OSASCRIPT_FAIL;
  process.env.FAKE_OSASCRIPT_HANG = '1';
  await assert.rejects(apple.checkSend({ timeoutMs: 800 }), (error) => code('timeout')(error) && /Allow/.test(error.message));
});

test('wrong arguments never reach osascript', async () => {
  const before = readFileSync(log, 'utf8');
  for (const args of [
    undefined, { text: 'x' }, { chatGuid: ALEX, to: '+15550100001', text: 'x' }, { chatGuid: ALEX, text: '' },
    { chatGuid: ALEX, text: 'a\0b' }, { to: '12345', text: 'x' }, { to: '+15550100001', text: 'x', service: 'fax' },
  ]) await assert.rejects(apple.sendText(args), code('invalid_arguments'));
  assert.equal(readFileSync(log, 'utf8'), before);
});

test('normalizeRecipient', () => {
  const good = {
    'Kim@Example.com ': 'kim@example.com', '(555) 010-0001': '+15550100001', '555.010.0001': '+15550100001',
    '1 555 010 0001': '+15550100001', '+44 20 7946 0000': '+442079460000',
  };
  for (const [input, output] of Object.entries(good)) assert.equal(normalizeRecipient(input, 'US'), output);
  for (const input of ['', 'Kim', '12345', '+123', '25550100001', 'kim@', undefined]) {
    assert.throws(() => normalizeRecipient(input, 'US'), (error) => code('invalid_arguments')(error) && /country code/.test(error.message));
  }
});
