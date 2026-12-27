// Optional: this Mac behind the Figment connector (https://figment.so/icloud/pair). Off until you run
// `apple-connect pair` or choose it in the setup. The self-hosted server does not use this file.
//
// - Pairing: this Mac shows a code, you confirm it on figment.so, and this Mac asks once more before it connects.
// - The key of this Mac is made here and stays here. figment.so gets only its SHA-256.
// - One outbound connection. Figment can ask for the named reads in reads.mjs, for the apps that you left on,
//   and for the operations in sends.mjs, only when you turned sending on. A message that waits for you stays on this Mac.
import crypto from 'node:crypto';
import { keepConnected } from '../relay-client.mjs';
import { VERSION, sha256 } from '../util.mjs';
import { APPS, createReads } from './reads.mjs';
import { SENDS, createSends } from './sends.mjs';

export const PROTOCOL = 1;
const SOCKET_PROTOCOL = 'apple-connect-own-mac.v1';
const GO_WAIT_MS = 10_000;
export const UPDATE = 'npm install -g github:figment-so/apple-connect';
export const TOO_OLD = `This version (${VERSION}) is too old for Figment. Update it: ${UPDATE}`;

const isLocal = (url) => url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
function origin(value, what) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${what} is not an address.`); }
  if (url.protocol !== 'https:' && !isLocal(url)) throw new Error(`${what} must start with https://`);
  return url.origin;
}
// APPLE_CONNECT_FIGMENT_URL is for development and tests.
export const siteOf = (env = process.env) => origin(env.APPLE_CONNECT_FIGMENT_URL || 'https://figment.so', 'The Figment address');

async function post(site, action, body) {
  let response;
  try {
    response = await fetch(`${site}/api/icloud/own-mac/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(20_000),
    });
  } catch { throw Object.assign(new Error('Figment did not answer. Check your internet connection and try again.'), { code: 'no_answer' }); }
  const answer = await response.json().catch(() => ({}));
  if (response.ok) return answer;
  const code = typeof answer.error === 'string' ? answer.error : 'failed';
  const text = {
    mac_app_update_needed: TOO_OLD,
    pairing_ended: 'The code has expired. Run again: apple-connect pair',
    rate_limited: 'Too many tries. Wait one minute, then run again: apple-connect pair',
    not_found: 'Figment does not take own Macs at this time. Try again later.',
  }[code] ?? 'Figment could not do this now. Try again later.';
  throw Object.assign(new Error(text), { code });
}

/**
 * Pairs this Mac. `show({ code, page })` shows the code; `confirm(account)` asks the person here.
 * Returns what start() needs, and the key for the Keychain, or null when a person said no.
 */
export async function pair({ site, name, apps, send = false, show, confirm, waitMs }) {
  const started = await post(site, 'start', { name, app: VERSION, protocol: PROTOCOL });
  show({ code: started.code, page: `${site}/icloud/pair?code=${started.code}` });
  let answer;
  do {
    await new Promise((resolve) => setTimeout(resolve, waitMs ?? started.interval * 1000));
    // One lost answer does not end the pairing.
    answer = await post(site, 'poll', { secret: started.secret }).catch((error) => { if (error.code === 'no_answer' || error.code === 'rate_limited') return { status: 'pending' }; throw error; });
  } while (answer.status === 'pending');
  if (answer.status !== 'allowed') return { denied: true };
  if (!(await confirm(answer.account))) return { refused: true };
  const key = crypto.randomBytes(32).toString('base64url');
  const finish = () => post(site, 'finish', { secret: started.secret, keyHash: sha256(key) });
  // The same request again is safe: Figment knows it by the key.
  const made = await finish().catch((error) => { if (error.code === 'no_answer') return finish(); throw error; });
  if (!/^mac_[a-f0-9]{32}$/.test(made.macId) || !/^con_own_[a-f0-9-]{36}$/.test(made.connectionId)) throw new Error('Figment gave an answer that this version does not know. Try again later.');
  return { key, link: { site, macId: made.macId, connectionId: made.connectionId, relay: origin(made.relay, 'The relay address'), account: answer.account, apps: APPS.filter((app) => apps.includes(app)), send: send && apps.includes('messages') } };
}

export const leave = (link, key) => post(link.site, 'leave', { macId: link.macId, key });

/** Keeps this Mac connected while Apple Connect runs. `onState`: 'online', 'offline', 'unpaired', 'replaced', 'update'. */
export function connectFigment({ link, key, apple, store, log = () => {}, onState = () => {}, notify, confirmWaitMs, ...options }) {
  const reads = createReads({ apple, apps: link.apps });
  const sends = link.send === true && link.apps.includes('messages') ? createSends({ apple, store, notify, ...(confirmWaitMs === undefined ? {} : { confirmWaitMs }) }) : null;
  const operations = [...reads.operations, ...(sends ? SENDS : [])];
  // Before a message goes out, this Mac asks the relay if Figment still waits. A call that sat in a sleeping
  // Mac's connection is old: the relay does not answer it, and nothing is sent.
  const waiting = new Map();
  const stillWanted = (socket, id) => new Promise((resolve) => {
    const asked = Date.now();
    const timer = setTimeout(() => { waiting.delete(id); resolve(false); }, GO_WAIT_MS);
    waiting.set(id, () => { clearTimeout(timer); waiting.delete(id); resolve(Date.now() - asked < GO_WAIT_MS); });
    socket.send(JSON.stringify({ t: 'begin', id }));
  });
  async function answerTo(socket, { id, operation, params, idempotencyKey }) {
    if (!sends) return reads.answer(operation, params ?? {});
    if (operation === 'messages.hold') return { ok: true, data: await sends.hold(params, idempotencyKey) };
    if (operation === 'messages.release') return { ok: true, data: await sends.release(params, () => stillWanted(socket, id)) };
    if (operation === 'messages.drop') return { ok: true, data: sends.drop(params) };
    if (operation === 'messages.held' || operation === 'messages.receipt') {
      const data = await (operation === 'messages.held' ? sends.held(params) : sends.receipt(params)).catch(() => null);
      return data ? { ok: true, data } : { ok: false, error: 'not_found' };
    }
    return reads.answer(operation, params ?? {});
  }
  return keepConnected({
    backoffMs: [1_000, 2_000, 5_000, 15_000, 60_000],
    ...options,
    endpoint: `${link.relay.replace(/^http/, 'ws')}/v1/macs/${link.macId}/connect`,
    protocols: [SOCKET_PROTOCOL, `key.${key}`],
    finalCodes: { 4003: 'unpaired' },
    onState: (state) => { if (state !== 'connecting') onState(state === 'unauthorized' ? 'unpaired' : state); },
    onOpen: (socket) => socket.send(JSON.stringify({ t: 'hello', app: VERSION, protocol: PROTOCOL, operations })),
    async onText(socket, text) {
      let frame;
      try { frame = JSON.parse(text); } catch { return; }
      if (frame?.t === 'update') { onState('update'); return; }
      if (frame?.t === 'go') { waiting.get(frame.id)?.(); return; }
      if (frame?.t !== 'call' || typeof frame.id !== 'string') return;
      // This Mac answers for its own pairing only.
      const answer = frame.connectionId !== link.connectionId ? { ok: false, error: 'failed' } : await answerTo(socket, frame);
      const app = String(frame.operation).split('.')[0];
      if (['messages.hold', 'messages.release'].includes(frame.operation) && answer.ok) log(`message for Figment: ${answer.data.delivery === 'not_sent' ? `not sent (${answer.data.reason})` : answer.data.state === 'held' ? 'kept on this Mac' : answer.data.state}`);
      else if (answer.ok && !['messages.status', 'contacts.resolve', ...SENDS].includes(frame.operation)) log(`Figment read ${app[0].toUpperCase()}${app.slice(1)} for your assistant.`);
      if (!answer.ok) log(`Figment asked for ${app} and got: ${answer.error}`);
      socket.send(JSON.stringify({ t: 'answer', id: frame.id, ...answer }));
    },
  });
}
