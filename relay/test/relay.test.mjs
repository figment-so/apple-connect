// Runs the real Worker in Cloudflare's local runtime (workerd) and connects the real
// client of the Mac to it. No Cloudflare account is involved.
// RELAY_SLOW_TESTS=1 adds the tests that wait for the 60 s and 90 s limits.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createTestHarness } from 'wrangler';
import { startRelayClient } from '../../src/relay-client.mjs';
import { connect } from '../../src/ws.mjs';

const SECRET = 'local-test-secret_0123456789';
const MIB = 1024 * 1024;
const root = fileURLToPath(new URL('..', import.meta.url));
const worker = (secrets) => createTestHarness({ root, workers: [{ configPath: './wrangler.jsonc', secrets }] });

const harness = worker({ RELAY_SECRET: SECRET });
let base;

before(async () => {
  base = (await harness.listen()).url.origin;
});
after(() => harness.close());
beforeEach(() => untilHealth('offline')); // the Mac of the test before has left

// Starts a Mac and waits until it is online. Stops it after the test.
async function startMac(t, handle = () => ({ status: 200, headers: {}, body: 'ok' }), options = {}) {
  const states = [];
  let mac;
  await new Promise((resolve) => {
    mac = startRelayClient({
      url: base, secret: SECRET, handle, ...options,
      onState: (state) => {
        states.push(state);
        if (state === 'online') resolve();
      },
    });
  });
  t.after(() => mac.stop());
  return { stop: () => mac.stop(), states };
}

async function health() {
  return (await fetch(`${base}/__relay/health`)).json();
}

async function untilHealth(state) {
  for (let i = 0; i < 100; i++) {
    if ((await health()).mac === state) return;
    await sleep(20);
  }
  assert.fail(`health never became ${state}`);
}

// fetch() cannot set every header (Connection, for example), node:http can.
function rawRequest(path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    http.request(base + path, { method, headers }, (response) => {
      let body = '';
      response.setEncoding('utf8').on('data', (chunk) => { body += chunk; })
        .on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    }).on('error', reject).end();
  });
}

const upgradeStatus = (headers, protocols, url = base) => new Promise((resolve) => {
  const ws = connect(`${url.replace('http', 'ws')}/__relay/connect`, {
    headers, protocols, onOpen: () => { ws.close(); resolve(101); }, onError: (err) => resolve(err.status),
  });
});

test('503 before the Mac connects and after it stops', async (t) => {
  assert.deepEqual(await health(), { ok: true, mac: 'offline' });

  const check = async () => {
    const api = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(api.status, 503);
    assert.equal(api.headers.get('retry-after'), '15');
    assert.deepEqual(await api.json(), {
      error: 'mac_offline', message: 'The Mac is not connected. Start Apple Connect on the Mac.',
    });
  };
  await check();
  const page = await fetch(`${base}/`, { headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
  assert.equal(page.status, 503);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(await page.text(), /The Mac is not connected\. Start Apple Connect on the Mac\./);

  const mac = await startMac(t);
  assert.deepEqual(await health(), { ok: true, mac: 'online' });
  assert.equal((await fetch(`${base}/mcp`)).status, 200);
  mac.stop();
  await untilHealth('offline');
  await check();
});

test('GET and POST reach the Mac with method, path, query, body and headers', async (t) => {
  const seen = [];
  await startMac(t, (request) => {
    seen.push(request);
    return { status: 201, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-mine': 'yes' }, body: 'Grüße' };
  });

  const got = await fetch(`${base}/a%20b/c?x=1&y=%2F`, { headers: { authorization: 'Bearer token', cookie: 'sid=1; b=2' } });
  assert.equal(got.status, 201);
  assert.equal(await got.text(), 'Grüße');
  assert.equal(got.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(got.headers.get('x-mine'), 'yes');
  assert.equal(got.headers.get('cache-control'), 'no-store');
  assert.equal(got.headers.get('x-robots-tag'), 'noindex');
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].path, '/a%20b/c?x=1&y=%2F');
  assert.equal(seen[0].body.length, 0);
  assert.equal(seen[0].headers.authorization, 'Bearer token');
  assert.equal(seen[0].headers.cookie, 'sid=1; b=2');
  assert.equal(seen[0].headers['x-forwarded-host'], new URL(base).host);
  assert.equal(seen[0].headers['x-forwarded-proto'], 'https');
  assert.match(seen[0].remoteIp, /^(127\.0\.0\.1|::1)$/);
  assert.equal(seen[0].via, 'relay');

  const bytes = Buffer.from([0, 255, 128, 10, 13]);
  await fetch(`${base}/mcp`, { method: 'POST', body: bytes, headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(seen[1].method, 'POST');
  assert.deepEqual(seen[1].body, bytes);
  assert.equal(seen[1].headers['content-type'], 'application/octet-stream');
});

test('a caller cannot forge forwarding headers; hop-by-hop headers stop at the relay', async (t) => {
  let headers;
  await startMac(t, (request) => {
    headers = request.headers;
    return { status: 200, headers: [['keep-alive', 'timeout=9'], ['cache-control', 'max-age=5']], body: '' };
  });
  const response = await rawRequest('/', {
    headers: {
      'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http', 'x-forwarded-for': '6.6.6.6',
      'x-forwarded-port': '1', 'x-real-ip': '6.6.6.6', 'cf-connecting-ip': '6.6.6.6', 'cf-ray': 'fake',
      forwarded: 'for=6.6.6.6', 'true-client-ip': '6.6.6.6', te: 'trailers', 'x-normal': 'kept',
    },
  });
  assert.equal(headers['x-forwarded-host'], new URL(base).host);
  assert.equal(headers['x-forwarded-proto'], 'https');
  assert.equal(headers['x-normal'], 'kept');
  // On a real deployment Cloudflare's edge overwrites cf-connecting-ip, the source of
  // x-real-ip. The local runtime keeps the caller's value, so x-real-ip is not checked here.
  const forwarded = Object.keys(headers).filter((name) => /^(cf-|x-forwarded-|forwarded|true-client-ip|te$|connection)/.test(name));
  assert.deepEqual(forwarded.sort(), ['x-forwarded-host', 'x-forwarded-proto']);
  assert.notEqual(response.headers['keep-alive'], 'timeout=9');
  assert.equal(response.headers['cache-control'], 'max-age=5', 'the Mac may set its own');
});

test('two set-cookie headers arrive intact', async (t) => {
  const cookies = ['sid=1; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly', 'csrf=2; Secure'];
  await startMac(t, () => ({ status: 302, headers: [['location', '/next'], ...cookies.map((c) => ['set-cookie', c])], body: '' }));
  const response = await fetch(`${base}/login`, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/next');
  assert.deepEqual(response.headers.getSetCookie(), cookies);
});

test('answers without a body, HEAD, and answers that cannot be sent', async (t) => {
  await startMac(t, ({ path }) => ({
    '/204': { status: 204, headers: {}, body: '' },
    '/head': { status: 200, headers: { 'x-mine': 'yes' }, body: 'not sent' },
    '/bad': { status: 200, headers: { 'bad name': 'x' }, body: '' },
  }[path]));
  assert.equal((await fetch(`${base}/204`)).status, 204);
  const head = await fetch(`${base}/head`, { method: 'HEAD' });
  assert.equal(head.headers.get('x-mine'), 'yes');
  assert.equal(await head.text(), '');
  const bad = await fetch(`${base}/bad`);
  assert.equal(bad.status, 502);
  assert.deepEqual(await bad.json(), { error: 'bad_mac_response' });
});

test('wrong or missing secret: 401; both ways to carry the right one work', async () => {
  assert.equal(await upgradeStatus({}, ['apple-connect.v1', 'key.wrong']), 401);
  assert.equal(await upgradeStatus({}, ['apple-connect.v1']), 401);
  assert.equal(await upgradeStatus({}, []), 401);
  assert.equal(await upgradeStatus({ authorization: 'Bearer wrong' }, []), 401);
  assert.deepEqual(await health(), { ok: true, mac: 'offline' });
  assert.equal(await upgradeStatus({}, ['apple-connect.v1', `key.${SECRET}`]), 101);
  assert.equal(await upgradeStatus({ authorization: `Bearer ${SECRET}` }, ['apple-connect.v1']), 101);
  await untilHealth('offline');

  const states = [];
  const mac = startRelayClient({ url: base, secret: 'wrong', handle() {}, onState: (state) => states.push(state) });
  while (states.length < 2) await sleep(10);
  mac.stop();
  assert.deepEqual(states, ['connecting', 'unauthorized']);
});

test('a relay without RELAY_SECRET lets nobody connect', async () => {
  const bare = worker({});
  try {
    const { url } = await bare.listen();
    assert.equal(await upgradeStatus({}, ['apple-connect.v1', 'key.'], url.origin), 503);
    const response = await fetch(`${url.origin}/__relay/connect`);
    assert.deepEqual(await response.json(), { error: 'relay_not_configured' });
  } finally {
    await bare.close();
  }
});

test('a second Mac replaces the first', async (t) => {
  let release;
  const busy = new Promise((resolve) => { release = resolve; });
  let started;
  const arrived = new Promise((resolve) => { started = resolve; });
  const first = await startMac(t, () => { started(); return busy; });
  const inFlight = fetch(`${base}/`);
  await arrived;

  await startMac(t, () => ({ status: 200, headers: {}, body: 'second' }));
  while (first.states.at(-1) !== 'replaced') await sleep(10);
  assert.deepEqual(first.states, ['connecting', 'online', 'replaced']);

  const lost = await inFlight; // it does not wait for the time limit
  assert.equal(lost.status, 502);
  assert.deepEqual(await lost.json(), { error: 'mac_disconnected' });
  release({ status: 200, headers: {}, body: 'too late' });
  assert.equal(await (await fetch(`${base}/`)).text(), 'second');
});

test('bodies: 1 MiB passes each way, one byte more is 413', async (t) => {
  await startMac(t, ({ body }) => ({ status: 200, headers: {}, body }));
  const full = Buffer.alloc(MIB, 'z');
  const echoed = await fetch(`${base}/`, { method: 'POST', body: full });
  assert.equal(echoed.status, 200);
  assert.ok(Buffer.from(await echoed.arrayBuffer()).equals(full));

  const tooBig = Buffer.alloc(MIB + 1, 'z');
  const refused = await fetch(`${base}/`, { method: 'POST', body: tooBig });
  assert.equal(refused.status, 413);
  assert.deepEqual(await refused.json(), { error: 'body_too_large' });

  // The same without a content-length header.
  const stream = new Blob([tooBig]).stream();
  const chunked = await fetch(`${base}/`, { method: 'POST', body: stream, duplex: 'half' });
  assert.equal(chunked.status, 413);
  await chunked.text();
});

test('20 parallel requests each get their own answer', async (t) => {
  await startMac(t, async ({ path, body }) => {
    await sleep(Math.random() * 100);
    return { status: 200, headers: {}, body: `${path} ${body}` };
  });
  const answers = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const response = await fetch(`${base}/n/${i}`, { method: 'POST', body: `body ${i}` });
    return response.text();
  }));
  assert.deepEqual(answers, Array.from({ length: 20 }, (_, i) => `/n/${i} body ${i}`));
});

test('the relay answers pings itself', async () => {
  const pong = await new Promise((resolve, reject) => {
    const ws = connect(`${base.replace('http', 'ws')}/__relay/connect`, {
      protocols: ['apple-connect.v1', `key.${SECRET}`],
      onOpen: () => ws.send('ping'),
      onMessage: (text) => { ws.close(); resolve(text); },
      onError: reject,
    });
  });
  assert.equal(pong, 'pong');
  await untilHealth('offline');
});

test('unknown addresses under /__relay/ do not reach the Mac', async () => {
  assert.equal((await fetch(`${base}/__relay/other`)).status, 404);
});

const slow = { skip: !process.env.RELAY_SLOW_TESTS && 'set RELAY_SLOW_TESTS=1' };

test('slow: a Mac that does not answer within 60 s is a 504', slow, async (t) => {
  await startMac(t, () => new Promise(() => {}));
  const start = Date.now();
  const response = await fetch(`${base}/`);
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), { error: 'mac_timeout' });
  assert.ok(Math.abs(Date.now() - start - 60_000) < 3_000);
});

test('slow: a Mac that is silent for 90 s is offline; its next ping brings it back', slow, async (t) => {
  await startMac(t, undefined, { pingMs: 100_000, staleMs: 200_000 });
  await sleep(85_000);
  assert.equal((await health()).mac, 'online');
  await sleep(7_000);
  assert.equal((await health()).mac, 'offline');
  await sleep(15_000);
  assert.equal((await health()).mac, 'online');
});
