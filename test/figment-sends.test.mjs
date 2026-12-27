// What figment.so can send through a paired Mac: only when its owner turned it on, once for each key, and never late.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectFigment } from '../src/figment/link.mjs';
import { createSends } from '../src/figment/sends.mjs';
import { openStore } from '../src/store.mjs';
import { newDir } from './helpers.mjs';
import { startServer } from './ws-server.mjs';

const CHAT = 'iMessage;-;+15550100001';
const yes = async () => true;
function mac(apple = {}) {
  const store = openStore(newDir(), Date.now);
  const sent = [];
  const all = {
    maxRowId: async () => 1, getChat: async (guid) => (guid === CHAT ? { guid, participants: ['+15550100001'], service: 'iMessage' } : null), nameIndex: async () => null,
    normalizeRecipient: (value) => value, fullNumber: (value) => value, chatsWithExactly: async () => [],
    sendText: async (message) => { sent.push(message); }, findSent: async ({ chatGuid, text }) => (sent.some((message) => message.text === text) ? { guid: 'G1', chatGuid, state: 'submitted' } : null), getStatus: async () => ({ state: 'delivered' }), ...apple,
  };
  return { store, sent, apple: all, sends: createSends({ apple: all, store, confirmWaitMs: 1 }) };
}

test('one key sends once; the receipt says what happened later', async () => {
  const { sends, sent } = mac();
  const first = await sends.send({ chatGuid: CHAT, text: 'Hi' }, 'k1', yes);
  assert.deepEqual(first, { state: 'submitted', delivery: 'submitted', retrySend: false, guid: 'G1' });
  await Promise.all([1, 2, 3].map(() => sends.send({ chatGuid: CHAT, text: 'Hi' }, 'k1', yes)));
  await Promise.all([1, 2].map(() => sends.send({ chatGuid: CHAT, text: 'Both' }, 'k2', yes)));
  assert.deepEqual(sent.map((message) => message.text), ['Hi', 'Both']);
  assert.equal((await sends.receipt({ idempotencyKey: 'k1' })).state, 'delivered');
});

test('a person with no conversation yet gets the first message; an unknown group gets nothing', async () => {
  const { sends, sent } = mac({ findSent: async () => null });
  await sends.send({ chatGuid: 'SMS;-;+15550100009', text: 'New' }, 'k1', yes);
  assert.deepEqual([sent[0].to, sent[0].service, sent[0].chatGuid], ['+15550100009', 'SMS', undefined]);
  assert.deepEqual(await sends.send({ chatGuid: 'iMessage;+;chat1', text: 'New' }, 'k2', yes), { state: 'failed', delivery: 'not_sent', reason: 'not_found', retrySend: false });
  assert.equal(sent.length, 1);
});

test('a send that Figment no longer waits for is not sent, now or later', async () => {
  const { sends, sent } = mac();
  assert.equal((await sends.send({ chatGuid: CHAT, text: 'Late' }, 'k1', async () => false)).reason, 'too_late');
  assert.equal((await sends.send({ chatGuid: CHAT, text: 'Late' }, 'k1', yes)).delivery, 'not_sent');
  // Never seen here: first only "not known", and after Figment closes it the key can never send.
  assert.equal(await sends.receipt({ idempotencyKey: 'k2' }), null);
  assert.equal((await sends.receipt({ idempotencyKey: 'k2', close: true })).delivery, 'not_sent');
  assert.equal((await sends.send({ chatGuid: CHAT, text: 'Late' }, 'k2', yes)).delivery, 'not_sent');
  assert.equal(sent.length, 0);
});

test('"not sent" is said only when it is certain', async () => {
  const fails = (code) => async () => { throw Object.assign(new Error('x'), { code }); };
  const refused = mac({ sendText: fails('permission_denied') });
  assert.equal((await refused.sends.send({ chatGuid: CHAT, text: 'a' }, 'k', yes)).delivery, 'not_sent');
  const hung = mac({ sendText: fails('timeout'), findSent: async () => null });
  assert.equal((await hung.sends.send({ chatGuid: CHAT, text: 'a' }, 'k', yes)).state, 'unknown');
  const bounced = mac({ findSent: async () => ({ guid: 'G', chatGuid: CHAT, state: 'failed' }) });
  assert.deepEqual(await bounced.sends.send({ chatGuid: CHAT, text: 'a' }, 'k', yes), { state: 'failed', delivery: 'failed', retrySend: false });
  const disk = mac();
  const save = disk.store.save;
  let saves = 0;
  disk.store.save = () => { saves += 1; if (saves > 2) throw new Error('disk full'); return save(); };
  assert.equal((await disk.sends.send({ chatGuid: CHAT, text: 'a' }, 'k', yes)).state, 'unknown');
  assert.equal(disk.sent.length, 1);
});

test('over the connection: off by default, and each message waits for the word of the relay', async (t) => {
  const site = await startServer(t);
  const connectionId = 'con_own_1';
  const join = async (send) => {
    const one = mac();
    const link = { relay: site.http, macId: 'mac_1', connectionId, apps: ['messages'], ...(send === undefined ? {} : { send }) };
    const client = connectFigment({ link, key: 'k'.repeat(43), apple: { ...one.apple, listConversations: async () => ({ data: [] }) }, store: one.store, confirmWaitMs: 1 });
    t.after(() => client.stop());
    const peer = await site.peer();
    const read = async () => JSON.parse((await peer.next()).text);
    return { ...one, peer, read, hello: await read(), say: (frame) => peer.text(JSON.stringify(frame)) };
  };
  const call = { t: 'call', id: 'c1', connectionId, operation: 'messages.send', params: { chatGuid: CHAT, text: 'Hello' }, idempotencyKey: 'k1' };

  const off = await join();
  assert.ok(!off.hello.operations.some((name) => /send|receipt/.test(name)));
  off.say(call);
  assert.deepEqual(await off.read(), { t: 'answer', id: 'c1', ok: false, error: 'app_off' });

  const on = await join(true);
  assert.ok(on.hello.operations.includes('messages.send') && on.hello.operations.includes('messages.receipt'));
  on.say(call);
  assert.deepEqual(await on.read(), { t: 'begin', id: 'c1' });
  assert.equal(on.sent.length, 0);
  on.say({ t: 'go', id: 'other' });
  on.say({ t: 'go', id: 'c1' });
  assert.equal((await on.read()).data.state, 'submitted');
  assert.equal(on.sent.length, 1);
  on.say({ ...call, id: 'c2', operation: 'messages.status', params: {} });
  assert.deepEqual((await on.read()).data.capabilities, { newConversations: true, relayAll: true });
  on.say({ ...call, id: 'c3', operation: 'messages.receipt', params: { idempotencyKey: 'nope' } });
  assert.equal((await on.read()).error, 'not_found');
  assert.equal(off.sent.length, 0);
});
