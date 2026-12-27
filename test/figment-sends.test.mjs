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
  let now = Date.now();
  const notices = [];
  const sends = createSends({ apple: all, store, clock: () => now, confirmWaitMs: 1, notify: (notice) => notices.push(notice) });
  const send = async (params, key, wanted = yes) => { const kept = await sends.hold(params, key); return kept.state === 'held' ? sends.release({ idempotencyKey: key }, wanted) : kept; };
  return { store, sent, notices, apple: all, sends, send, later: (ms) => { now += ms; } };
}

test('a message waits on this Mac until the yes, and goes out once', async () => {
  const { sends, sent, store, notices } = mac();
  const message = { chatGuid: CHAT, text: 'Hi' };
  assert.deepEqual(await sends.hold({ ...message, ask: true }, 'k1'), { state: 'held', newConversation: false });
  assert.match(notices[0].body, /Approve it on figment\.so/);
  assert.deepEqual(await sends.held({ idempotencyKey: 'k1' }), { state: 'held', chatGuid: CHAT, text: 'Hi', name: null, newConversation: false, recipients: ['+15550100001'] });
  assert.deepEqual(await sends.receipt({ idempotencyKey: 'k1' }), { state: 'held' });
  assert.equal((await sends.hold({ ...message, text: 'Other' }, 'k1')).reason, 'idempotency_conflict');
  assert.equal(sent.length, 0);
  await Promise.all([1, 2, 3].map(() => sends.release({ idempotencyKey: 'k1' }, yes)));
  assert.deepEqual(await sends.release({ idempotencyKey: 'k1' }, yes), { state: 'delivered', delivery: 'delivered', retrySend: false });
  assert.equal((await sends.hold(message, 'k1')).state, 'delivered');
  assert.equal(sent.length, 1);
  // Sent: the text is gone here too, and the page gets the result only.
  assert.ok(!JSON.stringify(store.state).includes('"Hi"'));
  assert.equal((await sends.held({ idempotencyKey: 'k1' })).text, undefined);
});

test('the same message two times at once is one message', async () => {
  const { sends, sent } = mac();
  const both = await Promise.all([1, 2].map(() => sends.hold({ chatGuid: CHAT, text: 'Both' }, 'k')));
  assert.deepEqual(both.map((one) => one.state), ['held', 'held']);
  await Promise.all([1, 2].map(() => sends.release({ idempotencyKey: 'k' }, yes)));
  assert.equal(sent.length, 1);
});

test('each answer about a waiting message says if the person is new, also a repeat and two calls at once', async () => {
  const { sends, sent } = mac();
  for (const [chatGuid, newConversation] of [['iMessage;-;+15550100009', true], [CHAT, false]]) {
    const hold = () => sends.hold({ chatGuid, text: 'Hi' }, `k${newConversation}`);
    for (const answer of [...await Promise.all([hold(), hold(), hold()]), await hold()]) assert.deepEqual(answer, { state: 'held', newConversation });
  }
  assert.equal(sent.length, 0);
});

test('no, no answer, or an unknown key: nothing goes out and the text is deleted', async () => {
  const { sends, sent, store, later } = mac();
  await sends.hold({ chatGuid: CHAT, text: 'Secret one' }, 'no');
  sends.drop({ idempotencyKey: 'no' });
  assert.equal((await sends.release({ idempotencyKey: 'no' }, yes)).reason, 'denied');
  await sends.hold({ chatGuid: CHAT, text: 'Secret two' }, 'slow');
  later(10 * 60_000 + 1);
  assert.equal((await sends.release({ idempotencyKey: 'slow' }, yes)).reason, 'expired');
  assert.equal((await sends.release({ idempotencyKey: 'never' }, yes)).reason, 'too_late');
  assert.equal(await sends.held({ idempotencyKey: 'other' }), null);
  assert.equal(sent.length, 0);
  assert.ok(!JSON.stringify(store.state).includes('Secret'));
});

test('a person with no conversation yet gets the first message; an unknown group gets nothing', async () => {
  const { sends, send, sent } = mac({ findSent: async () => null });
  assert.equal((await sends.hold({ chatGuid: 'SMS;-;+15550100009', text: 'New' }, 'k1')).newConversation, true);
  await sends.release({ idempotencyKey: 'k1' }, yes);
  assert.deepEqual([sent[0].to, sent[0].service, sent[0].chatGuid], ['+15550100009', 'SMS', undefined]);
  assert.deepEqual(await send({ chatGuid: 'iMessage;+;chat1', text: 'New' }, 'k2'), { state: 'failed', delivery: 'not_sent', reason: 'not_found', retrySend: false });
  assert.equal(sent.length, 1);
});

test('40 different conversations a day; one that got a message today is always open', async () => {
  const { send, sent } = mac({ getChat: async (guid) => ({ guid, participants: ['+15550100001'], service: 'iMessage' }) });
  for (let n = 0; n < 40; n += 1) await send({ chatGuid: `iMessage;+;chat${n}`, text: `t${n}` }, `k${n}`);
  assert.equal((await send({ chatGuid: 'iMessage;+;chat40', text: 'x' }, 'k40')).reason, 'daily_chats');
  assert.equal((await send({ chatGuid: 'iMessage;+;chat3', text: 'again' }, 'k41')).state, 'submitted');
  assert.equal(sent.length, 41);
});

test('a send that Figment no longer waits for is not sent, now or later', async () => {
  const { sends, send, sent } = mac();
  assert.equal((await send({ chatGuid: CHAT, text: 'Late' }, 'k1', async () => false)).reason, 'too_late');
  assert.equal((await sends.release({ idempotencyKey: 'k1' }, yes)).delivery, 'not_sent');
  // Never seen here: first only "not known", and after Figment closes it the key can never send.
  assert.equal(await sends.receipt({ idempotencyKey: 'k2' }), null);
  assert.equal((await sends.receipt({ idempotencyKey: 'k2', close: true })).delivery, 'not_sent');
  assert.equal((await send({ chatGuid: CHAT, text: 'Late' }, 'k2')).delivery, 'not_sent');
  await sends.hold({ chatGuid: CHAT, text: 'Late' }, 'k3');
  assert.equal((await sends.receipt({ idempotencyKey: 'k3', close: true })).reason, 'too_late');
  assert.equal((await sends.release({ idempotencyKey: 'k3' }, yes)).delivery, 'not_sent');
  assert.equal(sent.length, 0);
});

test('"not sent" is said only when it is certain', async () => {
  const fails = (code) => async () => { throw Object.assign(new Error('x'), { code }); };
  const refused = mac({ sendText: fails('permission_denied') });
  assert.equal((await refused.send({ chatGuid: CHAT, text: 'a' }, 'k')).delivery, 'not_sent');
  const hung = mac({ sendText: fails('timeout'), findSent: async () => null });
  assert.equal((await hung.send({ chatGuid: CHAT, text: 'a' }, 'k')).state, 'unknown');
  const bounced = mac({ findSent: async () => ({ guid: 'G', chatGuid: CHAT, state: 'failed' }) });
  assert.deepEqual(await bounced.send({ chatGuid: CHAT, text: 'a' }, 'k'), { state: 'failed', delivery: 'failed', retrySend: false });
  const disk = mac();
  await disk.sends.hold({ chatGuid: CHAT, text: 'a' }, 'k');
  const save = disk.store.save;
  let saves = 0;
  disk.store.save = () => { saves += 1; if (saves > 1) throw new Error('disk full'); return save(); };
  assert.equal((await disk.sends.release({ idempotencyKey: 'k' }, yes)).state, 'unknown');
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
  const call = { t: 'call', id: 'c1', connectionId, operation: 'messages.hold', params: { chatGuid: CHAT, text: 'Hello' }, idempotencyKey: 'k1' };

  const off = await join();
  assert.ok(!off.hello.operations.some((name) => /hold|held|release|drop|receipt/.test(name)));
  off.say(call);
  assert.deepEqual(await off.read(), { t: 'answer', id: 'c1', ok: false, error: 'app_off' });

  const on = await join(true);
  assert.ok(['hold', 'held', 'release', 'drop', 'receipt'].every((name) => on.hello.operations.includes(`messages.${name}`)));
  on.say(call);
  assert.equal((await on.read()).data.state, 'held');
  on.say({ ...call, operation: 'messages.held', params: { idempotencyKey: 'k1' } });
  assert.equal((await on.read()).data.text, 'Hello');
  on.say({ ...call, operation: 'messages.release', params: { idempotencyKey: 'k1' } });
  assert.deepEqual(await on.read(), { t: 'begin', id: 'c1' });
  assert.equal(on.sent.length, 0);
  on.say({ t: 'go', id: 'other' });
  on.say({ t: 'go', id: 'c1' });
  assert.equal((await on.read()).data.state, 'submitted');
  assert.equal(on.sent.length, 1);
  on.say({ ...call, id: 'c3', operation: 'messages.receipt', params: { idempotencyKey: 'nope' } });
  assert.equal((await on.read()).error, 'not_found');
  assert.equal(off.sent.length, 0);
});
