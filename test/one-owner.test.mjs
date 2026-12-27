// The command line and the running server, as real processes on synthetic data in a temp folder.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hashOwnerCode } from '../src/owner.mjs';
import { buildFixtures } from './fixtures/build.mjs';
import { CALLBACK, CODE, field, newDir } from './helpers.mjs';

const BIN = fileURLToPath(new URL('../bin/apple-connect.mjs', import.meta.url));
const running = new Set();
after(() => { for (const child of running) child.kill('SIGKILL'); });

function script(path, lines) {
  writeFileSync(path, `#!/bin/sh\n${lines}\n`);
  chmodSync(path, 0o755);
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function newMac(config = {}) {
  const dir = newDir();
  const home = join(dir, 'home');
  const paths = buildFixtures(dir, { now: new Date() });
  script(join(dir, 'slow-send.sh'), `sleep 1.5\nexec "${paths.osascriptBin}" "$@"`);
  mkdirSync(join(dir, 'bin'));
  // Stands in for Cloudflare's tunnel tool.
  script(join(dir, 'bin', 'cloudflared'), 'echo "https://trial-one.trycloudflare.com Registered tunnel connection" >&2\nexec sleep 60');
  writeFileSync(join(dir, 'paths.json'), JSON.stringify({ ...paths, region: 'US', osascriptBin: join(dir, 'slow-send.sh') }));
  mkdirSync(home, { mode: 0o700 });
  const port = await freePort();
  writeFileSync(join(home, 'config.json'), JSON.stringify({ mode: 'local', publicUrl: null, port, ownerCode: hashOwnerCode(CODE), ...config }));
  const env = {
    PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, HOME: dir, APPLE_CONNECT_HOME: home, APPLE_CONNECT_SECRETS_FILE: join(home, 'secrets.json'),
    APPLE_CONNECT_TEST_PATHS: join(dir, 'paths.json'), FAKE_OSASCRIPT_LOG: join(dir, 'sends.log'), FAKE_OSASCRIPT_APPEND_DB: paths.messagesDb,
  };
  function launch(args) {
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(child);
    const seen = { child, text: '' };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { seen.text += chunk; });
    seen.ended = new Promise((resolve) => child.on('exit', (code) => { running.delete(child); resolve({ code, text: seen.text }); }));
    return seen;
  }
  async function start(...args) {
    const seen = launch(['start', ...args]);
    const end = Date.now() + 15_000;
    while (!/Ready\./.test(seen.text)) {
      if (Date.now() > end || seen.child.exitCode !== null) throw new Error(`No start: ${seen.text}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return seen;
  }
  const read = (name) => JSON.parse(readFileSync(join(home, name), 'utf8'));
  const sends = () => (existsSync(env.FAKE_OSASCRIPT_LOG) ? readFileSync(env.FAKE_OSASCRIPT_LOG, 'utf8').trim().split('\n').length : 0);
  return { base: `http://127.0.0.1:${port}`, home, launch, run: (...args) => launch(args).ended, start, read, sends };
}

async function connect(base, { code = CODE, sendMode = 'auto' } = {}) {
  const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' });
  const { client_id: clientId } = await (await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Test Bot', redirect_uris: [CALLBACK] }) })).json();
  const verifier = 'v'.repeat(50);
  const query = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, code_challenge_method: 'S256', code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url') });
  const page = await (await fetch(`${base}/oauth/authorize?${query}`)).text();
  const decided = await post('/oauth/authorize', { request_id: field(page, 'request_id'), csrf: field(page, 'csrf'), decision: 'allow', service: 'messages', send_mode: sendMode, owner_code: code });
  if (decided.status !== 302) return { status: decided.status };
  const { access_token: token } = await (await post('/oauth/token', { grant_type: 'authorization_code', code: new URL(decided.headers.get('location')).searchParams.get('code'), client_id: clientId, code_verifier: verifier })).json();
  const call = async (name, args = {}) => {
    const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return { status: response.status, result: (await response.json()).result?.structuredContent };
  };
  return { status: 302, call };
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('commands during a send: a removed bot stays removed, and one key sends once', async () => {
  const mac = await newMac();
  await mac.start();
  const bot = await connect(mac.base);
  const message = { to: '+15550100002', text: 'hello', idempotencyKey: 'k1' };
  const sending = bot.call('figment_send_message', message);
  await pause(300); // the send takes 1.5 seconds
  assert.match((await mac.run('send-mode', 'auto')).text, /sends without asking/);
  const again = bot.call('figment_send_message', message);
  const removed = await mac.run('bots', 'remove', '1');
  assert.equal(removed.code, 0, removed.text);
  await Promise.all([sending, again]);
  assert.equal(mac.sends(), 1);
  assert.equal((await bot.call('figment_list_conversations')).status, 401);
  assert.deepEqual(mac.read('state.json').grants, {});
  assert.deepEqual(Object.values(mac.read('state.json').tokens), []);
  assert.equal(Object.keys(mac.read('state.json').sends).length, 1);
});

test('send-mode and owner-code reach the running server and stay', async () => {
  const mac = await newMac();
  await mac.start();
  const bot = await connect(mac.base);
  const sending = bot.call('figment_send_message', { to: '+15550100002', text: 'hello', idempotencyKey: 'k1' });
  await pause(300);
  await mac.run('send-mode', 'ask', '1');
  const newCode = /[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/.exec((await mac.run('owner-code')).text)[0];
  await sending;
  assert.equal(Object.values(mac.read('state.json').grants)[0].sendMode, 'approve');
  assert.equal((await bot.call('figment_get_messages_connection')).result.sending, 'approve_each');
  assert.equal((await connect(mac.base)).status, 403); // the old code
  assert.equal((await connect(mac.base, { code: newCode })).status, 302);
});

test('commands work when no server runs, also after a crash of the server', async () => {
  const mac = await newMac();
  const server = await mac.start();
  await connect(mac.base);
  server.child.kill('SIGKILL');
  await server.ended;
  assert.equal((await mac.run('send-mode', 'ask')).code, 0);
  assert.equal(Object.values(mac.read('state.json').grants)[0].sendMode, 'approve');
  assert.match((await mac.run('status')).text, /not running/);
  assert.equal((await mac.run('bots', 'remove', '1')).code, 0);
  assert.deepEqual(mac.read('state.json').grants, {});
});

test('a second server on the same folder does not start, also on another port', async () => {
  const mac = await newMac();
  await mac.start();
  const second = mac.run('start', '--port', String(await freePort()));
  const result = await Promise.race([second, pause(5000)]);
  assert.equal(result?.code, 1);
  assert.match(result.text, /already runs on this Mac/);
});

test('start --try leaves the saved setup as it was', async () => {
  const saved = { mode: 'relay', publicUrl: 'https://apple-connect.example.workers.dev' };
  const mac = await newMac(saved);
  const server = await mac.start('--try');
  assert.match(server.text, /https:\/\/trial-one\.trycloudflare\.com\/mcp/);
  await mac.run('owner-code'); // a save in the middle of the run
  assert.match((await mac.run('status')).text, /trial-one/);
  server.child.kill('SIGTERM');
  await server.ended;
  const { mode, publicUrl } = mac.read('config.json');
  assert.deepEqual({ mode, publicUrl }, saved);
});

test('the link of a relay comes when the relay answers, not before', async () => {
  const relayPort = await freePort();
  const mac = await newMac({ mode: 'relay', publicUrl: `http://127.0.0.1:${relayPort}` });
  writeFileSync(join(mac.home, 'secrets.json'), JSON.stringify({ 'relay-secret': 'test-secret' }));
  const seen = mac.launch(['start']);
  const until = async (pattern) => {
    for (const end = Date.now() + 15_000; !pattern.test(seen.text); await pause(20)) if (Date.now() > end) throw new Error(`Not seen: ${pattern} in ${seen.text}`);
  };
  await until(/No connection yet/);
  assert.doesNotMatch(seen.text, /Ready\.|Lost the relay/);
  const sockets = new Set();
  const relay = createHttpServer();
  relay.on('upgrade', (request, socket) => {
    sockets.add(socket);
    const accept = crypto.createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: apple-connect.v1\r\n\r\n`);
  });
  await new Promise((resolve) => relay.listen(relayPort, '127.0.0.1', resolve));
  await until(/Ready\./);
  assert.equal(seen.text.match(/Ready\./g).length, 1);
  seen.child.kill();
  await seen.ended;
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => relay.close(resolve));
});
