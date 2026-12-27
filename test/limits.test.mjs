// What a stranger who knows only the address can make this Mac do.
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { after, test } from 'node:test';
import { fetchClientDocument } from '../src/cimd.mjs';
import { CALLBACK, newServer } from './helpers.mjs';

test('sign-in pages of strangers are not written to disk and have a limit per address', async () => {
  const server = newServer();
  const clientId = await server.register();
  const before = server.onDisk();
  const statuses = [];
  for (let index = 0; index < 40; index += 1) statuses.push((await server.authorize(clientId, { state: 'STRANGER', ip: '203.0.113.5' })).status);
  assert.equal(statuses.filter((status) => status === 200).length, 30);
  assert.equal(statuses.at(-1), 429);
  assert.equal(server.onDisk(), before);
  assert.equal((await server.connect()).decided.status, 302); // the owner is not touched
  assert.doesNotMatch(server.onDisk(), /STRANGER/);
  server.time.now += 16 * 60_000;
  assert.equal((await server.authorize(clientId, { ip: '203.0.113.5' })).status, 200);
});

test('a flood of sign-in pages from many networks does not stop the next sign-in', async () => {
  const server = newServer();
  const clientId = await server.register();
  for (let index = 0; index < 1010; index += 1) assert.equal((await server.authorize(clientId, { ip: `203.0.${index % 250}.${index % 7}` })).status, 200);
  assert.equal((await server.connect()).decided.status, 302);
});

test('addresses of one IPv6 network count as one caller', async () => {
  const server = newServer();
  const clientId = await server.register();
  const statuses = [];
  for (let index = 0; index < 31; index += 1) statuses.push((await server.authorize(clientId, { ip: `2001:db8:77:${index.toString(16)}::5` })).status);
  assert.equal(statuses.filter((status) => status === 200).length, 30);
  assert.equal(statuses.at(-1), 429);
  assert.equal((await server.authorize(clientId, { ip: '2001:db8:78::5' })).status, 200);
});

test('a very long state is refused; a normal one comes back', async () => {
  const server = newServer();
  const clientId = await server.register();
  assert.equal((await server.authorize(clientId, { state: 'x'.repeat(5000) })).status, 400);
  assert.equal((await server.authorize(clientId, { state: 'x'.repeat(4000) })).status, 200);
});

test('registrations that nobody allowed stay few, but never push out the one that the owner adds now', async () => {
  const server = newServer();
  const bot = await server.connect();
  const mine = await server.register();
  for (let index = 0; index < 250; index += 1) { server.time.now += 1000; await server.register({}, { ip: `203.0.113.${index}` }); }
  assert.equal((await server.authorize(mine)).status, 200); // 250 strangers later, the owner's new assistant is still known
  server.time.now += 20 * 60_000;
  await server.register({}, { ip: '203.0.114.1' });
  assert.ok(Object.keys(server.store.state.clients).length <= 203);
  assert.equal((await bot.mcp('figment_list_conversations')).status, 200);
});

test('a stranger can make the Mac fetch only a few assistant addresses', async () => {
  const fetched = [];
  const server = newServer({ fetchDocument: async (url) => { fetched.push(url); return { client_id: url, client_name: 'Doc', redirect_uris: [CALLBACK] }; } });
  const open = (index, ip) => server.authorize(`https://site${index}.example/client.json`, { ip });
  for (let index = 0; index < 15; index += 1) await open(index, '203.0.113.5');
  assert.equal(fetched.length, 10);
  assert.equal((await open(0, '203.0.113.6')).status, 200); // a known one needs no new fetch
  for (let index = 100; index < 250; index += 1) await open(index, `203.0.113.${index}`);
  assert.equal(fetched.length, 100);
});

// --- the fetch itself, against a slow server on this Mac in place of the internet ---

const real = { lookup: dns.lookup, get: https.get };
let pretend;
async function answerWith(handler) {
  pretend?.closeAllConnections();
  pretend?.close();
  pretend = http.createServer(handler);
  await new Promise((resolve) => pretend.listen(0, '127.0.0.1', resolve));
  dns.lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  https.get = ({ path, headers, timeout }, onResponse) => http.get({ host: '127.0.0.1', port: pretend.address().port, path, headers, timeout }, onResponse);
}
after(() => { Object.assign(dns, { lookup: real.lookup }); https.get = real.get; pretend?.closeAllConnections(); pretend?.close(); });
const ID = 'https://bot.example/client.json';
const within = (ms, promise) => Promise.race([promise, new Promise((resolve) => { setTimeout(resolve, ms, 'still waiting').unref(); })]);

test('a good assistant document is read', async () => {
  await answerWith((_request, response) => response.end(JSON.stringify({ client_id: ID, client_name: 'Doc' })));
  assert.equal((await fetchClientDocument(ID)).client_name, 'Doc');
});

test('a server that sends one byte at a time is stopped at the deadline', async () => {
  await answerWith((_request, response) => {
    const drip = setInterval(() => response.write(' '), 20);
    response.on('close', () => clearInterval(drip));
  });
  const result = await within(1500, fetchClientDocument(ID, { timeoutMs: 200 }).catch((error) => error.message));
  assert.match(result, /did not answer in time/);
});

test('a server that stops in the middle does not leave the request hanging', async () => {
  await answerWith((_request, response) => { response.writeHead(200, { 'content-length': 500 }); response.write('{'); setTimeout(() => response.destroy(), 30); });
  const result = await within(1500, fetchClientDocument(ID, { timeoutMs: 1000 }).catch((error) => error.message));
  assert.match(result, /stopped in the middle/);
});
