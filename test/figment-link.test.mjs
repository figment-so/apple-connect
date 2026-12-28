// `apple-connect pair` and `unpair` as real processes, against a pretend figment.so on this computer.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hashOwnerCode } from '../src/owner.mjs';
import { VERSION } from '../src/util.mjs';
import { buildFixtures } from './fixtures/build.mjs';
import { CODE, newDir } from './helpers.mjs';
import { startServer } from './ws-server.mjs';

const BIN = fileURLToPath(new URL('../bin/apple-connect.mjs', import.meta.url));
const running = new Set();
after(() => { for (const child of running) child.kill('SIGKILL'); });
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const until = async (check, what) => {
  for (let i = 0; i < 500; i += 1) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 20)); }
  throw new Error(`Not seen: ${what()}`);
};

// The four requests of the app, and the relay on the same address.
async function pretendFigment(t, { decision = 'allowed', refuse = {} } = {}) {
  const site = { calls: [], decision, refuse };
  const made = { macId: `mac_${'a'.repeat(32)}`, connectionId: `con_own_${crypto.randomUUID()}` };
  const server = await startServer(t, {
    onRequest(request, response) {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        const action = request.url.split('/').at(-1);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        site.calls.push([action, body]);
        const answer = site.refuse[action] ? [site.refuse[action][0], { error: site.refuse[action][1] }] : [200, {
          start: { code: 'BCDF-GHJK', secret: 'the-secret', page: 'https://elsewhere.example/', expiresIn: 600, interval: 3 },
          poll: site.decision === 'allowed' ? { status: 'allowed', account: 'a•••@example.com' } : { status: site.decision },
          finish: { ...made, relay: server.http, account: 'a•••@example.com' },
          leave: { ok: true },
        }[action]];
        response.writeHead(answer[0], { 'content-type': 'application/json' }).end(JSON.stringify(answer[1]));
      });
    },
  });
  return Object.assign(site, made, server);
}

function newMac(site, config = {}) {
  const dir = newDir();
  const home = join(dir, 'home');
  const paths = buildFixtures(dir, { now: new Date() });
  writeFileSync(join(dir, 'paths.json'), JSON.stringify({ ...paths, region: 'US' }));
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, 'config.json'), JSON.stringify(config));
  const env = {
    PATH: '/usr/bin:/bin', HOME: dir, APPLE_CONNECT_HOME: home, APPLE_CONNECT_SECRETS_FILE: join(home, 'secrets.json'),
    APPLE_CONNECT_TEST_PATHS: join(dir, 'paths.json'), APPLE_CONNECT_FIGMENT_URL: site.http, APPLE_CONNECT_PAIR_WAIT_MS: '10',
  };
  const launch = (...args) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(child);
    const seen = { child, text: '' };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { seen.text += chunk; });
    seen.ended = new Promise((resolve) => child.on('exit', (code) => { running.delete(child); resolve({ code, text: seen.text }); }));
    return seen;
  };
  return { launch, run: (...args) => launch(...args).ended, config: () => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')),
    key: () => (existsSync(env.APPLE_CONNECT_SECRETS_FILE) ? JSON.parse(readFileSync(env.APPLE_CONNECT_SECRETS_FILE, 'utf8'))['figment-key'] : undefined), home };
}
const answerTo = async (peer, frame) => { peer.text(JSON.stringify(frame)); return JSON.parse((await peer.next()).text); };

test('pair, answer reads over the one connection, unpair', async (t) => {
  const site = await pretendFigment(t);
  const mac = newMac(site);
  const app = mac.launch('pair', '--yes', '--apps', 'messages,notes');
  const peer = await site.peer();
  const hello = JSON.parse((await peer.next()).text);
  assert.deepEqual([hello.t, hello.app, hello.protocol], ['hello', VERSION, 1]);
  assert.ok(hello.operations.includes('messages.list') && hello.operations.includes('notes.get'));
  assert.ok(!hello.operations.some((name) => /contacts|reminders|send/.test(name)));

  // The key stays on this Mac: the site got its hash only, and the relay gets it in the handshake.
  const key = mac.key();
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(site.calls.find(([action]) => action === 'finish')[1].keyHash, sha(key));
  assert.ok(!JSON.stringify([site.calls, mac.config()]).includes(key) && !app.text.includes(key));
  assert.equal(peer.request.url, `/v1/macs/${site.macId}/connect`);
  assert.deepEqual(peer.request.headers['sec-websocket-protocol'].split(', '), ['apple-connect-own-mac.v1', `key.${key}`]);
  assert.match(app.text, /BCDF-GHJK/);
  assert.match(app.text, new RegExp(`${site.http}/icloud/pair\\?code=BCDF-GHJK`), 'the page is on the Figment address of this app, whatever the answer says');

  const call = (extra) => ({ t: 'call', id: 'one', connectionId: site.connectionId, operation: 'messages.list', params: { limit: 1, offset: 0 }, ...extra });
  const answer = await answerTo(peer, call());
  assert.deepEqual([answer.t, answer.id, answer.ok, answer.data.items.length], ['answer', 'one', true, 1]);
  assert.equal((await answerTo(peer, call({ connectionId: `con_own_${crypto.randomUUID()}` }))).ok, false, 'a call for another pairing');
  assert.equal((await answerTo(peer, call({ operation: 'contacts.list' }))).error, 'app_off');
  await until(() => /Figment read Messages for your assistant/.test(app.text), () => app.text);
  assert.ok(!app.text.includes(answer.data.items[0].text), 'no message text in the log');
  peer.text('{"t":"update"}');
  await until(() => /too old for Figment\. Update it: npm install -g/.test(app.text), () => app.text);

  assert.match((await mac.run('status')).text, /Figment: a•••@example\.com, messages, notes; sending off; connected/);
  assert.match((await mac.run('unpair')).text, /no longer paired/);
  assert.deepEqual(site.calls.at(-1), ['leave', { macId: site.macId, key }]);
  assert.equal(mac.key(), undefined);
  assert.equal(mac.config().figment, null);
  assert.equal((await peer.next()).opcode, 8, 'the running app closes its connection');
});

test('a self-hosted server stays as it is beside the pairing, and never calls Figment without one', async (t) => {
  const site = await pretendFigment(t);
  const mac = newMac(site, { mode: 'local', port: 47000 + Math.floor(Math.random() * 500), ownerCode: hashOwnerCode(CODE) });
  const server = mac.launch('start');
  await until(() => /Ready\./.test(server.text), () => server.text);
  assert.deepEqual([site.calls.length, site.attempts()], [0, 0]);
  const paired = await mac.run('pair', '--yes', '--apps', 'notes');
  assert.match(paired.text, /already runs on this Mac and is now connected/);
  const peer = await site.peer();
  assert.ok(JSON.parse((await peer.next()).text).operations.includes('notes.list'));
  assert.equal((await fetch(`http://127.0.0.1:${mac.config().port}/mcp`, { method: 'POST' })).status, 401, 'the own server still answers');
  assert.equal(mac.config().mode, 'local');
});

test('nothing is kept when a person says no, the code ends, or the app is too old', async (t) => {
  for (const [options, words] of [[{ decision: 'denied' }, /denied this Mac/], [{ refuse: { poll: [410, 'pairing_ended'] } }, /expired.*apple-connect pair/],
    [{ refuse: { start: [409, 'mac_app_update_needed'] } }, /too old for Figment\. Update it: npm install -g github:figment-so\/apple-connect/]]) {
    const site = await pretendFigment(t, options);
    const mac = newMac(site);
    assert.match((await mac.run('pair', '--yes', '--no-start')).text, words);
    assert.deepEqual([mac.key(), mac.config().figment], [undefined, undefined]);
    assert.ok(!site.calls.some(([action]) => action === 'finish'));
  }
  // Without --yes the person at this Mac must answer. Nobody is there: not connected.
  const site = await pretendFigment(t);
  const mac = newMac(site);
  assert.match((await mac.run('pair', '--no-start')).text, /Not connected/);
  assert.ok(!site.calls.some(([action]) => action === 'finish'));
});

test('a pairing that figment.so ended is final: the app says so and does not call again', async (t) => {
  const site = await pretendFigment(t);
  const mac = newMac(site);
  const app = mac.launch('pair', '--yes');
  const peer = await site.peer();
  await peer.next();
  peer.close(4003, 'unpaired');
  await until(() => /no longer paired with Figment/.test(app.text), () => app.text);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(site.attempts(), 1);
});
