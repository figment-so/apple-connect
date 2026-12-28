// Event handlers on synthetic Messages data: made-up messages go into a sample database in a temp folder.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApple } from '../src/apple/index.mjs';
import { RETRY_MS, createEvents } from '../src/events.mjs';
import { handlerProblem, matches, signature } from '../src/handlers.mjs';
import { createTools } from '../src/tools.mjs';
import { buildFixtures, text, typedstream } from './fixtures/build.mjs';
import { newDir } from './helpers.mjs';

const BIN = fileURLToPath(new URL('../bin/apple-connect.mjs', import.meta.url));
const ALEX = '+15550100001';
const SAM = '+15550100002';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanups = [];
after(() => cleanups.forEach((clean) => clean()));

async function until(check, what = 'the event') {
  for (const end = Date.now() + 10_000; !(await check()); await pause(10)) if (Date.now() > end) throw new Error(`Not seen in time: ${what}`);
}

// A receiver on this Mac. `status` can change while it runs.
async function newReceiver(status = 200) {
  const receiver = { status, got: [] };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      receiver.got.push({ headers: request.headers, body, event: JSON.parse(body) });
      if (receiver.status) response.writeHead(receiver.status).end(); // 0: never answers
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { server.closeAllConnections?.(); server.close(); });
  receiver.url = `http://127.0.0.1:${server.address().port}/hook?key=private-part`;
  receiver.texts = () => receiver.got.map(({ event }) => event.message.text);
  return receiver;
}

function newMac(handlers = []) {
  const dir = newDir();
  const time = { now: Date.now() };
  const paths = buildFixtures(dir, { now: new Date(time.now) });
  const apple = createApple({ region: 'US', paths, osascriptBin: paths.osascriptBin });
  const kept = {};
  const secrets = { get: (name) => kept[name] ?? null, set: (name, value) => { kept[name] = value; } };
  const lines = [];
  let count = 0;
  const sql = (statement) => execFileSync('/usr/bin/sqlite3', ['-cmd', '.timeout 5000', paths.messagesDb, statement]);
  // chat 1: Alex, chat 2: the group with Alex and Sam. handle 1: Alex, 2: Sam.
  function add(value, { chat = 1, handle = 1, own = 0, at = time.now, reaction = 0, guid = `NEW-${count += 1}`, body } = {}) {
    const date = `${BigInt(at - Date.UTC(2001, 0, 1)) * 1_000_000n}`;
    sql(`BEGIN; INSERT INTO message (guid, text, attributedBody, handle_id, service, date, is_from_me, associated_message_type)
      VALUES (${text(guid)}, ${text(value)}, ${body ? `X'${body.toString('hex')}'` : 'NULL'}, ${handle}, 'iMessage', ${date}, ${own}, ${reaction});
      ${chat ? `INSERT INTO chat_message_join SELECT ${chat}, MAX(ROWID), ${date} FROM message;` : ''} COMMIT;`);
    return guid;
  }
  const write = (list) => writeFileSync(join(dir, 'handlers.json'), JSON.stringify(list));
  const createdAt = new Date(time.now).toISOString();
  write(handlers.map((entry, index) => ({ id: `h${index + 1}`, on: 'message', createdAt, ...entry })));
  const engine = (options = {}) => createEvents({ store: { dir }, apple, secrets, clock: () => time.now, log: (line) => lines.push(line), postMs: 300, ...options });
  // One look, then waits until all that was started has ended.
  async function look(events) { await events.tick(); await until(() => events.idle(), 'the end of the deliveries'); }
  return { dir, paths, time, apple, kept, lines, add, sql, write, engine, look };
}

const message = (changes = {}) => ({ guid: 'm', text: 'Hello Invoice 7', date: '2026-01-01T00:00:00.000Z', isFromMe: false, handle: ALEX, chatGuid: 'c1', chatIdentifier: ALEX, isGroup: false, ...changes });

test('filters: direction, people, conversation, text and reactions', async () => {
  const { apple } = newMac();
  const fits = (handler, changes) => matches({ on: 'message', ...handler }, message(changes), apple.samePerson);
  const mine = { isFromMe: true, handle: null };
  assert.equal(fits({}), true);
  assert.equal(fits({}, mine), false); // received only, unless something else is asked
  assert.equal(fits({ direction: 'sent' }, mine), true);
  assert.equal(fits({ direction: 'sent' }), false);
  assert.equal(fits({ direction: 'both' }) && fits({ direction: 'both' }, mine), true);
  assert.equal(fits({ people: ['(555) 010-0001'] }), true);
  assert.equal(fits({ people: [SAM] }), false);
  assert.equal(fits({ people: [SAM, ALEX] }), true);
  assert.equal(fits({ people: ['+445550100001'] }), false); // the same last digits, another country
  assert.equal(fits({ people: ['KIM@example.com'] }, { handle: 'kim@example.com' }), true);
  assert.equal(fits({ people: [ALEX], direction: 'both' }, mine), true);
  assert.equal(fits({ people: [ALEX], direction: 'both' }, { ...mine, isGroup: true }), false); // a group has no single receiver
  assert.equal(fits({ people: [ALEX] }, { isGroup: true, chatGuid: 'c2' }), true);
  assert.equal(fits({ chat: 'c1' }) && !fits({ chat: 'c2' }), true);
  assert.equal(fits({ contains: 'invoice' }) && !fits({ contains: 'receipt' }), true);
  assert.equal(fits({}, { reaction: 'love' }), false);
  assert.equal(fits({ on: 'reaction' }, { reaction: 'love' }) && !fits({ on: 'reaction' }), true);
});

test('a handler with a mistake says what is wrong', () => {
  const problem = (entry) => handlerProblem({ on: 'message', ...entry });
  assert.equal(problem({ post: 'http://localhost:3000/x' }), null);
  assert.equal(problem({ run: './handler.sh' }), null);
  assert.match(problem({}), /Give one of/);
  assert.match(problem({ run: 'x', post: 'https://example.com' }), /Give one of/);
  assert.match(problem({ post: 'ftp://example.com' }), /https/);
  assert.match(problem({ post: 'https://me:pw@example.com' }), /password/);
  assert.match(problem({ on: 'call', run: 'x' }), /"on"/);
  assert.match(problem({ run: 'x', people: [] }), /"people"/);
});

test('a new message is posted once, signed, with the message and the name of the person', async () => {
  const receiver = await newReceiver();
  const mac = newMac([{ people: [ALEX], post: receiver.url }]);
  const events = mac.engine();
  await mac.look(events);
  assert.equal(receiver.got.length, 0); // 18 old messages, no event
  mac.time.now += 1000;
  const guid = mac.add('The parcel is here');
  mac.add('Not from Alex', { chat: 2, handle: 2 });
  mac.add('My own answer', { own: 1 });
  for (let i = 0; i < 3; i += 1) await mac.look(events);
  assert.deepEqual(receiver.texts(), ['The parcel is here']);
  const [{ headers, body, event }] = receiver.got;
  assert.deepEqual([event.type, event.connectionId, event.countDelta, event.handlerId], ['messages.new', 'local', 1, 'h1']);
  assert.equal(event.newestMessageAt, new Date(mac.time.now).toISOString());
  assert.deepEqual([event.message.guid, event.message.handle, event.message.isFromMe, event.message.isGroup], [guid, ALEX, false, false]);
  assert.match(event.contactNames[ALEX], /Alex/);
  // The check from the guide of hosted Apple Connect.
  const expected = `v1=${crypto.createHmac('sha256', mac.kept['hook-h1']).update(`${headers['figment-webhook-timestamp']}.${body}`).digest('hex')}`;
  assert.equal(headers['figment-webhook-signature'], expected);
  assert.equal(headers['figment-webhook-id'], event.id);
  assert.match(event.id, /^evt_[0-9a-f]{32}$/);
  assert.notEqual(signature('other', headers['figment-webhook-timestamp'], body), expected);
});

test('once only, also after a restart; what came in between is delivered', async () => {
  const receiver = await newReceiver();
  const mac = newMac([{ post: receiver.url }, { post: receiver.url, contains: 'two' }]);
  const first = mac.engine();
  mac.add('one');
  await mac.look(first);
  first.stop();
  mac.add('two');
  const second = mac.engine();
  await mac.look(second);
  await mac.look(second);
  second.stop();
  await mac.look(mac.engine());
  assert.deepEqual(receiver.texts().sort(), ['one', 'two', 'two']);
  assert.equal(new Set(receiver.got.map(({ event }) => event.id)).size, 3);
  assert.doesNotMatch(readFileSync(join(mac.dir, 'events.json'), 'utf8'), /"(one|two)"|private-part/);
  assert.equal(statSync(join(mac.dir, 'events.json')).mode & 0o777, 0o600);
});

test('no event for a message from before the handler', async () => {
  const receiver = await newReceiver();
  const mac = newMac([{ post: receiver.url }]);
  const events = mac.engine();
  await mac.look(events);
  mac.add('Late, but written before the handler', { at: mac.time.now - 60_000 });
  await mac.look(events);
  // A handler that joins later, written by hand without id and time.
  mac.time.now += 60_000;
  mac.add('Between');
  await mac.look(events);
  const other = await newReceiver();
  mac.write([{ on: 'message', post: other.url }]);
  await mac.look(events);
  mac.time.now += 1000;
  mac.add('After');
  await mac.look(events);
  await mac.look(events);
  assert.deepEqual(receiver.texts(), ['Between']);
  assert.deepEqual(other.texts(), ['After']);
});

test('history that Messages loads again gives no event', async () => {
  const receiver = await newReceiver();
  const mac = newMac([{ post: receiver.url }]);
  const events = mac.engine();
  const guid = mac.add('Hello');
  await mac.look(events);
  mac.sql(`DELETE FROM message WHERE guid = '${guid}'`);
  mac.add('Hello', { guid });
  await mac.look(events);
  // A new database starts its row numbers again.
  mac.sql("DELETE FROM message; DELETE FROM chat_message_join; DELETE FROM sqlite_sequence;");
  mac.add('Hello', { guid });
  mac.add('Really new');
  await mac.look(events);
  assert.deepEqual(receiver.texts().sort(), ['Hello', 'Really new']);
  // A month later an unknown old message appears.
  mac.time.now += 30 * 24 * 3600_000;
  await mac.look(events);
  mac.add('Three weeks old', { at: mac.time.now - 21 * 24 * 3600_000 });
  await mac.look(events);
  assert.equal(receiver.got.length, 2);
});

test('an older copy of the database that is put back repeats nothing', async () => {
  const mac = newMac();
  mac.write([{ id: 'a', on: 'message', run: 'cat >> out.txt', cwd: mac.dir, createdAt: new Date(mac.time.now).toISOString() }]);
  const events = mac.engine();
  const copy = join(mac.dir, 'copy.db');
  mac.add('a');
  mac.add('b');
  mac.sql(`VACUUM INTO '${copy}'`);
  mac.add('c');
  await mac.look(events);
  mac.sql(`ATTACH '${copy}' AS old; DELETE FROM message; DELETE FROM chat_message_join;
    INSERT INTO message SELECT * FROM old.message; INSERT INTO chat_message_join SELECT * FROM old.chat_message_join;
    UPDATE sqlite_sequence SET seq = (SELECT MAX(ROWID) FROM message) WHERE name = 'message';`);
  await mac.look(events);
  mac.add('c', { guid: 'NEW-3' }); // comes again from another device
  mac.add('d');
  await mac.look(events);
  const texts = readFileSync(join(mac.dir, 'out.txt'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).message.text);
  assert.deepEqual(texts, ['a', 'b', 'c', 'd']);
});

test('a command that hangs ends when Apple Connect stops', async () => {
  const mac = newMac();
  mac.write([{ id: 'a', on: 'message', run: 'trap "" TERM; echo $$ > pid.txt; while :; do sleep 1; done', cwd: mac.dir, createdAt: new Date(mac.time.now).toISOString() }]);
  const events = mac.engine();
  mac.add('hello');
  await events.tick();
  const file = join(mac.dir, 'pid.txt');
  await until(() => existsSync(file) && readFileSync(file, 'utf8').trim());
  await events.stop();
  const pid = Number(readFileSync(file, 'utf8'));
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the end of the command');
});

test('a failing handler is tried again with the same id, and holds up nobody', async () => {
  const [bad, silent, good] = [await newReceiver(500), await newReceiver(0), await newReceiver()];
  const mac = newMac([{ post: bad.url }, { post: silent.url }, { post: 'http://127.0.0.1:1/' }, { run: 'exit 3' }, { post: good.url }]);
  const events = mac.engine({ postMs: 1500 });
  mac.add('first');
  await events.tick();
  await until(() => good.got.length === 1);
  assert.equal(events.idle(), false); // the silent receiver still holds its own call
  await until(() => events.idle());
  mac.add('second');
  await mac.look(events);
  assert.deepEqual(good.texts(), ['first', 'second']);
  assert.deepEqual(bad.texts(), ['first', 'second']); // the second does not wait for the first
  bad.status = 204;
  mac.time.now += RETRY_MS[0] + 1000;
  await mac.look(events);
  await mac.look(events);
  assert.deepEqual(bad.texts(), ['first', 'second', 'first', 'second']);
  assert.equal(bad.got[0].event.id, bad.got[2].event.id);
  assert.match(mac.lines.join('\n'), /h1: HTTP 500[\s\S]*h4: the command failed, exit code 3/);
  assert.doesNotMatch(mac.lines.join('\n'), /private-part|whsec_|first|second/);
});

test('after the last try the event is dropped', async () => {
  const bad = await newReceiver(500);
  const mac = newMac([{ post: bad.url }]);
  const events = mac.engine();
  mac.add('hello');
  await mac.look(events);
  for (const wait of [...RETRY_MS, 24 * 3600_000, 24 * 3600_000]) { mac.time.now += wait; await mac.look(events); }
  assert.equal(bad.got.length, RETRY_MS.length + 1);
  assert.match(mac.lines.at(-1), /dropped after 7 tries/);
});

test('a command gets the event on standard input, runs once, and is stopped when it hangs', async () => {
  const mac = newMac();
  const file = join(mac.dir, 'out.txt');
  const createdAt = new Date(mac.time.now).toISOString();
  mac.write([{ id: 'a', on: 'message', run: 'cat >> out.txt; exit 1', cwd: mac.dir, createdAt }, { id: 'b', on: 'reaction', run: 'cat > reaction.txt; sleep 30', cwd: mac.dir, createdAt }]);
  const events = mac.engine({ runMs: 500 });
  mac.add('$(touch hacked) `touch hacked` "quoted" 🎉');
  mac.add('Loved “Yes”', { reaction: 2000 });
  await mac.look(events);
  mac.time.now += 24 * 3600_000;
  await mac.look(events);
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map((event) => event.message.text), ['$(touch hacked) `touch hacked` "quoted" 🎉']);
  assert.equal(existsSync(join(mac.dir, 'hacked')), false);
  const reaction = JSON.parse(readFileSync(join(mac.dir, 'reaction.txt'), 'utf8'));
  assert.deepEqual([reaction.type, reaction.message.reaction], ['reactions.new', 'love']);
  assert.match(mac.lines.join('\n'), /b: the command failed, stopped: it took too long/);
});

test('a message that Messages still writes is not missed', async () => {
  const receiver = await newReceiver();
  const mac = newMac([{ post: receiver.url }]);
  const events = mac.engine();
  await mac.look(events);
  mac.add(null, { chat: 0 });
  mac.add('next');
  await mac.look(events);
  assert.equal(receiver.got.length, 0);
  mac.sql(`UPDATE message SET attributedBody = X'${typedstream('complete now').toString('hex')}' WHERE guid = 'NEW-1';
    INSERT INTO chat_message_join SELECT 1, ROWID, date FROM message WHERE guid = 'NEW-1';`);
  await mac.look(events);
  assert.deepEqual(receiver.texts(), ['complete now', 'next']);
  mac.add(null); // never gets any content
  mac.add('last');
  await mac.look(events);
  mac.time.now += 6000;
  await mac.look(events);
  assert.equal(receiver.texts().at(-1), 'last');
});

test('a mistake in handlers.json keeps the handlers that work', async () => {
  const receiver = await newReceiver();
  const mac = newMac([{ post: receiver.url }]);
  const events = mac.engine();
  await mac.look(events);
  writeFileSync(join(mac.dir, 'handlers.json'), '[{ "on": ');
  mac.add('hello');
  await mac.look(events);
  assert.deepEqual(receiver.texts(), ['hello']);
  assert.match(mac.lines.join('\n'), /handlers\.json was not read/);
});

test('an assistant waits for a reply', async () => {
  const mac = newMac();
  const tools = createTools({ apple: mac.apple, oauth: {}, sending: {}, clock: Date.now, waitPollMs: 20 });
  const grant = { id: 'g', scopes: ['messages:read', 'contacts:read'] };
  const wait = async (args, by = grant) => (await tools.call(by, 'figment_wait_for_message', args)).result.structuredContent;
  const nothing = await wait({ from: [ALEX], timeoutSeconds: 1 });
  assert.deepEqual([nothing.data, nothing.timedOut], [[], true]);
  mac.add('Between two calls'); // the cursor holds the place
  mac.add('From Sam', { chat: 2, handle: 2 });
  const next = await wait({ from: ['(555) 010-0001'], cursor: nothing.cursor });
  assert.deepEqual([next.data.map((row) => row.text), next.timedOut], [['Between two calls'], false]);
  assert.match(next.contactNames[ALEX], /Alex/);

  const started = Date.now();
  const waiting = wait({ from: [ALEX, SAM], cursor: next.cursor, timeoutSeconds: 20 });
  await pause(200);
  mac.add('Mine', { own: 1 });
  mac.add('Yes, Friday works');
  const woken = await waiting;
  assert.deepEqual(woken.data.map((row) => row.text), ['Yes, Friday works']);
  assert.ok(Date.now() - started < 5000);

  const since = await wait({ since: new Date(mac.time.now).toISOString(), chatGuid: 'iMessage;+;chat100200300', timeoutSeconds: 1 });
  assert.deepEqual(since.data.map((row) => row.text), ['From Sam']);
  assert.equal((await wait({ from: ['Alex'] })).error, 'invalid_arguments');
  assert.equal((await wait({ chatGuid: 'nothing' })).error, 'chat_not_found');
  assert.equal((await wait({}, { id: 'g', scopes: [] })).error, 'scope_required');
  const gone = { id: 'g', scopes: ['messages:read'] };
  const ended = wait({ timeoutSeconds: 20 }, gone);
  await pause(100);
  gone.removed = true;
  assert.equal((await ended).error, 'access_removed');
});

test('the commands: on, handlers, test, secret and remove, beside a running server', async () => {
  const receiver = await newReceiver();
  const mac = newMac();
  const home = join(mac.dir, 'home');
  execFileSync('/bin/mkdir', ['-m', '700', home]);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ mode: 'local', port: 0, ownerCode: { salt: 'x', hash: 'x' } }));
  writeFileSync(join(mac.dir, 'paths.json'), JSON.stringify({ ...mac.paths, region: 'US' }));
  const env = { PATH: '/usr/bin:/bin', HOME: mac.dir, APPLE_CONNECT_HOME: home, APPLE_CONNECT_SECRETS_FILE: join(home, 'secrets.json'), APPLE_CONNECT_TEST_PATHS: join(mac.dir, 'paths.json') };
  const cli = (...args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd: mac.dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let seen = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { seen += chunk; });
    child.on('close', (code) => resolve({ code, text: seen }));
  });
  assert.match((await cli('handlers')).text, /No handlers yet/);
  const made = await cli('on', 'message', '--from', 'Alex', '--from', SAM, `--post=${receiver.url}`);
  assert.equal(made.code, 0, made.text);
  const secret = /whsec_[\w-]+/.exec(made.text)[0];
  assert.match(made.text, /Start it with/);
  assert.match((await cli('on', 'message', '--chat', 'camping', '--direction', 'both', '--run', 'cat > group.txt')).text, /Handler 2: messages, received and sent in camping → run cat/);
  for (const [args, said] of [
    [['on', 'message'], /Give one of/], [['on', 'call', '--run', 'x'], /Use:/], [['on', 'message', '--form', ALEX, '--run', 'x'], /Unknown option: --form/],
    [['on', 'message', '--from', 'Nobody Known', '--run', 'x'], /No contact/], [['on', 'message', '--from', ALEX, '--to', SAM, '--run', 'x'], /only one of/],
    [['on', 'message', '--chat', 'nothing', '--run', 'x'], /No group/], [['handlers', 'remove', '9'], /Give the number/],
  ]) { const result = await cli(...args); assert.equal(result.code, 1, args.join(' ')); assert.match(result.text, said); }

  const listed = (await cli('handlers')).text;
  assert.match(listed, /1 {2}messages from .*\+15550100001.* → http:\/\/127\.0\.0\.1:\d+\/…/);
  assert.match(listed, /in Camping Trip/);
  assert.doesNotMatch(listed, /private-part|whsec_/);
  assert.match((await cli('handlers', 'test', '1')).text, /It works: HTTP 200/);
  assert.equal(receiver.got[0].event.test, true);
  assert.equal(receiver.got[0].headers['figment-webhook-signature'], signature(secret, receiver.got[0].headers['figment-webhook-timestamp'], receiver.got[0].body));
  assert.match((await cli('handlers', 'secret', '1')).text, new RegExp(secret));

  mac.add('Before the start', { at: Date.now() });
  const server = spawn(process.execPath, [BIN, 'start', '--port', String(40_000 + (process.pid % 20_000))], { env, stdio: 'ignore' });
  cleanups.push(() => server.kill('SIGKILL'));
  await until(() => receiver.got.length === 2, 'the message from before the start');
  mac.add('For the group', { chat: 2, handle: 0, own: 1, at: Date.now() });
  await until(() => existsSync(join(mac.dir, 'group.txt')) && readFileSync(join(mac.dir, 'group.txt'), 'utf8').includes('For the group'), 'the command');
  assert.match((await cli('handlers', 'remove', '1')).text, /Removed handler 1/);
  assert.doesNotMatch(readFileSync(join(home, 'secrets.json'), 'utf8'), /hook-/);
  await pause(1500);
  mac.add('After the removal', { at: Date.now() });
  await pause(2500);
  assert.equal(receiver.got.length, 2);
  const ended = new Promise((resolve) => server.on('exit', resolve));
  server.kill('SIGTERM');
  assert.equal(await ended, 0);
});
