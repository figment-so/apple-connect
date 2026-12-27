import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from '../src/ws.mjs';
import { startRelayClient } from '../src/relay-client.mjs';
import { closePayload, frame, startServer } from './ws-server.mjs';

// A client whose callbacks land in an event list that a test can wait on.
function openClient(url, options) {
  const events = [];
  const waiting = [];
  const push = (...event) => (waiting.length > 0 ? waiting.shift()(event) : events.push(event));
  const ws = connect(url, {
    ...options,
    onOpen: () => push('open'),
    onMessage: (text) => push('message', text),
    onClose: (code, reason) => push('close', code, reason),
    onError: (err) => push('error', err),
  });
  return {
    ws,
    events,
    next: () => (events.length > 0 ? Promise.resolve(events.shift()) : new Promise((resolve) => waiting.push(resolve))),
  };
}

async function openPair(t, options) {
  const server = await startServer(t, options);
  const client = openClient(server.ws);
  const peer = await server.peer();
  assert.deepEqual(await client.next(), ['open']);
  return { client, peer };
}

// ---------------------------------------------------------------- ws.mjs

test('ws: all three length forms arrive intact in both directions', async (t) => {
  const { client, peer } = await openPair(t);
  for (const [length, short] of [[0, 0], [125, 125], [126, 126], [65535, 126], [65536, 127], [1_500_000, 127]]) {
    const text = 'abcdefghij'.repeat(length / 10 + 1).slice(0, length);
    assert.equal(client.ws.send(text), true);
    const got = await peer.next();
    assert.equal(got.opcode, 1);
    assert.equal(got.masked, true);
    assert.equal(got.short, short);
    assert.ok(got.text === text, `client to server, ${length} bytes`);

    peer.text(text);
    const [type, back] = await client.next();
    assert.equal(type, 'message');
    assert.ok(back === text, `server to client, ${length} bytes`);
  }
});

test('ws: fragments are joined, also around a ping and inside a character', async (t) => {
  const { client, peer } = await openPair(t);
  const bytes = Buffer.from('Grüße 👋 done');
  const cut = bytes.indexOf(0xf0) + 2; // in the middle of the emoji
  peer.raw(frame(1, bytes.subarray(0, 3), { fin: false }));
  peer.raw(frame(9, 'still there?'));
  peer.raw(frame(0, bytes.subarray(3, cut), { fin: false }));
  peer.raw(frame(0, bytes.subarray(cut)));
  const pong = await peer.next();
  assert.equal(pong.opcode, 10);
  assert.equal(pong.text, 'still there?');
  assert.deepEqual(await client.next(), ['message', 'Grüße 👋 done']);
});

test('ws: frames survive any split of the network packets', async (t) => {
  const { client, peer } = await openPair(t);
  peer.socket.setNoDelay(true);
  for (const byte of Buffer.concat([frame(1, 'x'.repeat(130)), frame(1, 'second')])) {
    peer.raw(Buffer.from([byte]));
    if (byte % 8 === 0) await sleep(1);
  }
  assert.deepEqual(await client.next(), ['message', 'x'.repeat(130)]);
  assert.deepEqual(await client.next(), ['message', 'second']);
});

test('ws: a message in the same packet as the handshake is not lost', async (t) => {
  const { client } = await openPair(t, { greeting: 'hello' });
  assert.deepEqual(await client.next(), ['message', 'hello']);
});

test('ws: ping() sends a ping frame', async (t) => {
  const { client, peer } = await openPair(t);
  client.ws.ping();
  assert.equal((await peer.next()).opcode, 9);
  peer.raw(frame(10, ''));
  peer.text('after');
  assert.deepEqual(await client.next(), ['message', 'after']);
});

test('ws: close from the server is answered and reported', async (t) => {
  const { client, peer } = await openPair(t);
  peer.close(4001, 'replaced');
  assert.deepEqual(await client.next(), ['close', 4001, 'replaced']);
  const reply = await peer.next();
  assert.equal(reply.opcode, 8);
  assert.equal(reply.payload.readUInt16BE(0), 4001);
  assert.equal(client.ws.send('late'), false);
});

test('ws: close from the client completes the handshake', async (t) => {
  const { client, peer } = await openPair(t);
  client.ws.close(1000, 'bye');
  const got = await peer.next();
  assert.equal(got.opcode, 8);
  assert.equal(got.payload.readUInt16BE(0), 1000);
  assert.equal(got.payload.subarray(2).toString(), 'bye');
  peer.close(1000, 'bye');
  assert.deepEqual(await client.next(), ['close', 1000, 'bye']);
});

test('ws: close does not wait forever for a dead server', async (t) => {
  const { client } = await openPair(t);
  client.ws.close();
  assert.deepEqual(await client.next(), ['close', 1006, '']);
});

test('ws: a dropped connection is close code 1006, once', async (t) => {
  const { client, peer } = await openPair(t);
  peer.socket.destroy();
  assert.deepEqual(await client.next(), ['close', 1006, '']);
  await sleep(30);
  assert.deepEqual(client.events, []);
});

test('ws: protocol faults end the connection with the right code', async (t) => {
  const tooBig = Buffer.alloc(10);
  tooBig[0] = 0x81;
  tooBig[1] = 127;
  tooBig.writeBigUInt64BE(BigInt(8 * 1024 * 1024 + 1), 2);
  const masked = frame(1, 'abcd');
  masked[1] |= 0x80;
  const cases = [
    ['over 8 MiB', tooBig, 1009],
    ['binary', frame(2, 'x'), 1003],
    ['masked', masked, 1002],
    ['continuation without a start', frame(0, 'x'), 1002],
    ['invalid UTF-8', frame(1, Buffer.from([0xff, 0xfe])), 1007],
  ];
  for (const [name, bytes, code] of cases) {
    const { client, peer } = await openPair(t);
    peer.raw(bytes);
    assert.equal((await client.next())[0], 'error', name);
    assert.deepEqual((await client.next()).slice(0, 2), ['close', code], name);
    assert.equal((await peer.next()).payload.readUInt16BE(0), code, name);
  }
});

test('ws: fragments together may not pass 8 MiB', async (t) => {
  const { client, peer } = await openPair(t);
  const half = Buffer.alloc(5 * 1024 * 1024, 'a');
  peer.raw(frame(1, half, { fin: false }));
  peer.raw(frame(0, half));
  assert.equal((await client.next())[0], 'error');
  assert.deepEqual((await client.next()).slice(0, 2), ['close', 1009]);
});

test('ws: a failed upgrade reports the HTTP status; a network fault has none', async (t) => {
  const refusing = await startServer(t, { refuse: 401 });
  const refused = openClient(refusing.ws);
  const [type, err] = await refused.next();
  assert.equal(type, 'error');
  assert.equal(err.status, 401);

  const lying = await startServer(t, { badAccept: true });
  const [, bad] = await openClient(lying.ws).next();
  assert.match(bad.message, /Sec-WebSocket-Accept/);
  assert.equal(bad.status, undefined);

  const [, fault] = await openClient('ws://127.0.0.1:1').next();
  assert.equal(fault.code, 'ECONNREFUSED');
  assert.equal(fault.status, undefined);
  await sleep(30);
  assert.deepEqual(refused.events, [], 'no onClose after a failed upgrade');
});

// ---------------------------------------------------------------- relay-client.mjs

function startClient(t, url, options = {}) {
  const states = [];
  const logs = [];
  const client = startRelayClient({
    url,
    secret: 'test-secret',
    handle: () => ({ status: 200, headers: {}, body: 'ok' }),
    backoffMs: [20, 40],
    onState: (state) => states.push(state),
    log: (line) => logs.push(line),
    ...options,
  });
  t.after(() => client.stop());
  return { client, states, logs };
}

const requestFrame = (extra) => JSON.stringify({
  t: 'req', id: 'r1', method: 'POST', path: '/mcp?a=1', headers: { 'x-real-ip': '203.0.113.7', 'content-type': 'text/plain' },
  body: Buffer.from('hi').toString('base64'), ...extra,
});

async function ask(peer, extra) {
  peer.text(requestFrame(extra));
  const answer = JSON.parse((await peer.next()).text);
  return { ...answer, body: Buffer.from(answer.body, 'base64').toString() };
}

async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail('waited 3 s in vain');
}

test('relay client: request -> handler -> response', async (t) => {
  const server = await startServer(t);
  let seen;
  const { states } = startClient(t, `${server.http}/`, {
    handle: async (request) => {
      seen = request;
      return { status: 201, headers: [['set-cookie', 'a=1'], ['set-cookie', 'b=2']], body: Buffer.from('made') };
    },
  });
  const peer = await server.peer();
  assert.equal(peer.request.url, '/__relay/connect');
  assert.equal(peer.request.headers['sec-websocket-protocol'], 'apple-connect.v1, key.test-secret');

  assert.deepEqual(await ask(peer), {
    t: 'res', id: 'r1', status: 201, headers: [['set-cookie', 'a=1'], ['set-cookie', 'b=2']], body: 'made',
  });
  assert.deepEqual(seen, {
    method: 'POST', path: '/mcp?a=1', headers: { 'x-real-ip': '203.0.113.7', 'content-type': 'text/plain' },
    body: Buffer.from('hi'), remoteIp: '203.0.113.7', via: 'relay',
  });
  assert.deepEqual(states, ['connecting', 'online']);
});

test('relay client: headers may be an object, with a list for one name', async (t) => {
  const server = await startServer(t);
  startClient(t, server.http, {
    handle: () => ({ status: 200, headers: { 'content-length': 2, 'set-cookie': ['a=1', 'b=2'] }, body: 'ok' }),
  });
  const { headers } = await ask(await server.peer());
  assert.deepEqual(headers, [['content-length', '2'], ['set-cookie', 'a=1'], ['set-cookie', 'b=2']]);
});

test('relay client: a handler fault is a plain 500 and leaks nothing', async (t) => {
  const server = await startServer(t);
  const results = [() => { throw new Error('private detail'); }, () => undefined, () => ({ status: 'x' })];
  const { logs } = startClient(t, server.http, { handle: () => results.shift()() });
  const peer = await server.peer();
  for (let i = 0; i < 3; i++) {
    const answer = await ask(peer);
    assert.equal(answer.status, 500);
    assert.equal(answer.body, '{"error":"internal_error"}');
  }
  assert.doesNotMatch(logs.join('\n'), /private detail|test-secret|\/mcp/);
});

test('relay client: an answer over 1 MiB becomes a 502', async (t) => {
  const server = await startServer(t);
  startClient(t, server.http, { handle: () => ({ status: 200, headers: {}, body: Buffer.alloc(1024 * 1024 + 1) }) });
  const answer = await ask(await server.peer());
  assert.equal(answer.status, 502);
  assert.equal(answer.body, '{"error":"response_too_large"}');
});

test('relay client: junk from the relay is ignored', async (t) => {
  const server = await startServer(t);
  startClient(t, server.http);
  const peer = await server.peer();
  peer.text('not json');
  peer.text('null');
  peer.text('{"t":"other"}');
  assert.equal((await ask(peer)).status, 200);
});

test('relay client: reconnects after a drop and works again', async (t) => {
  const server = await startServer(t);
  const { states } = startClient(t, server.http);
  (await server.peer()).socket.destroy();
  assert.equal((await ask(await server.peer())).status, 200);
  assert.deepEqual(states, ['connecting', 'online', 'offline', 'connecting', 'online']);
});

test('relay client: waits longer after each failure, and starts again after a stable time', async (t) => {
  const server = await startServer(t);
  startClient(t, server.http, { backoffMs: [10, 300], stableMs: 80 });
  const gap = async (peer) => {
    const start = Date.now();
    peer.socket.destroy();
    const next = await server.peer();
    return [Date.now() - start, next];
  };
  let peer = await server.peer();
  let ms;
  [ms, peer] = await gap(peer);
  assert.ok(ms < 200, `first wait is short (${ms} ms)`);
  [ms, peer] = await gap(peer);
  assert.ok(ms >= 290, `second wait is long (${ms} ms)`);
  await sleep(150);
  [ms, peer] = await gap(peer);
  assert.ok(ms < 200, `short again after a stable time (${ms} ms)`);
});

test('relay client: sends pings; reconnects when nothing comes back', async (t) => {
  const alive = await startServer(t);
  const good = startClient(t, alive.http, { pingMs: 20, staleMs: 120 });
  await alive.peer();
  await sleep(400);
  assert.deepEqual(good.states, ['connecting', 'online'], 'pongs keep it online');

  const silent = await startServer(t, { autoPong: false });
  const { states } = startClient(t, silent.http, { pingMs: 20, staleMs: 120 });
  const peer = await silent.peer();
  assert.equal((await peer.next()).text, 'ping');
  await silent.peer(); // the second connection
  assert.deepEqual(states.slice(0, 4), ['connecting', 'online', 'offline', 'connecting']);
});

test('relay client: a wrong secret (401) stops it', async (t) => {
  const server = await startServer(t, { refuse: 401 });
  const { states } = startClient(t, server.http);
  await until(() => states.includes('unauthorized'));
  await sleep(150);
  assert.equal(server.attempts(), 1);
  assert.deepEqual(states, ['connecting', 'unauthorized']);
});

test('relay client: another refusal (503) is tried again', async (t) => {
  const server = await startServer(t, { refuse: 503 });
  const { states } = startClient(t, server.http);
  await until(() => server.attempts() >= 3);
  assert.equal(states.includes('unauthorized'), false);
});

test('relay client: close code 4001 stops it', async (t) => {
  const server = await startServer(t);
  const { states } = startClient(t, server.http);
  (await server.peer()).close(4001, 'replaced');
  await until(() => states.includes('replaced'));
  await sleep(150);
  assert.equal(server.attempts(), 1);
  assert.deepEqual(states, ['connecting', 'online', 'replaced']);
});

test('relay client: stop() closes the connection and ends the retries', async (t) => {
  const server = await startServer(t);
  const { client, states } = startClient(t, server.http);
  const peer = await server.peer();
  await until(() => states.includes('online'));
  client.stop();
  assert.equal((await peer.next()).opcode, 8);
  await sleep(150);
  assert.equal(server.attempts(), 1);
  assert.deepEqual(states, ['connecting', 'online', 'offline']);
});

test('relay client: refuses a secret that a header cannot carry', () => {
  assert.throws(() => startRelayClient({ url: 'https://relay.example', secret: 'a, b', handle() {} }), TypeError);
});
