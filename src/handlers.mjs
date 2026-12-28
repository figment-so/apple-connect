// Event handlers: what the owner of this Mac wants to happen when a message comes.
// handlers.json holds them. The command line writes it, the running server reads it, and a person may edit it.
// One handler: { id, on: 'message' | 'reaction', direction, people, chat, contains, post | run, cwd, path, createdAt }.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { matcher } from './apple/util.mjs';
import { readJson, writeJson } from './store.mjs';
import { randomToken, sha256 } from './util.mjs';

const POST_MS = 10_000;
const RUN_MS = 10 * 60_000;
export const EVENTS = ['message', 'reaction'];
export const DIRECTIONS = ['received', 'sent', 'both'];

export const handlersFile = (dir) => path.join(dir, 'handlers.json');
export const progressFile = (dir) => path.join(dir, 'events.json');

// The first thing that is wrong with a handler, or null.
export function handlerProblem(entry) {
  const text = (value) => typeof value === 'string' && value.trim() !== '';
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'A handler must be an object.';
  if (!EVENTS.includes(entry.on)) return `"on" must be one of: ${EVENTS.join(', ')}.`;
  if (entry.id !== undefined && !/^[a-z0-9]{1,32}$/.test(entry.id)) return '"id" may hold only small letters and digits.';
  if (entry.direction !== undefined && !DIRECTIONS.includes(entry.direction)) return `"direction" must be one of: ${DIRECTIONS.join(', ')}.`;
  if (entry.people !== undefined && !(Array.isArray(entry.people) && entry.people.length && entry.people.every(text))) return '"people" must be a list of phone numbers or email addresses.';
  for (const key of ['chat', 'contains', 'cwd', 'path']) if (entry[key] !== undefined && !text(entry[key])) return `"${key}" must be a text.`;
  if (entry.createdAt !== undefined && Number.isNaN(Date.parse(entry.createdAt))) return '"createdAt" must be an ISO time.';
  if (text(entry.post) === text(entry.run)) return 'Give one of: a web address to post to, or a command to run.';
  if (entry.post !== undefined) {
    let url;
    try { url = new URL(entry.post); } catch { return 'The web address is not valid.'; }
    if (!['http:', 'https:'].includes(url.protocol)) return 'The web address must start with https:// or http://';
    if (url.username || url.password) return 'The web address must not hold a user name or a password.';
  }
  return null;
}

// All handlers in the file. An entry without an id gets one from its content, so it stays the same.
export function readHandlers(dir) {
  const list = readJson(handlersFile(dir), []);
  if (!Array.isArray(list)) throw new Error('handlers.json must hold a list.');
  return list.map((entry) => (entry && typeof entry === 'object' && entry.id === undefined ? { ...entry, id: sha256(JSON.stringify(entry)).slice(0, 8) } : entry));
}
export const writeHandlers = (dir, list) => writeJson(handlersFile(dir), list);

// Does this message start this handler? `samePerson` compares two numbers or addresses.
export function matches(handler, message, samePerson) {
  if ((handler.on === 'reaction') !== Boolean(message.reaction)) return false;
  const direction = handler.direction ?? 'received';
  if (direction !== 'both' && (direction === 'sent') !== message.isFromMe) return false;
  if (handler.chat !== undefined && handler.chat !== message.chatGuid) return false;
  if (handler.people !== undefined) {
    // Who wrote it. For a message of the owner: who gets it, in a conversation with one person.
    const other = message.isFromMe ? (message.isGroup ? null : message.chatIdentifier) : message.handle;
    if (!other || !handler.people.some((person) => samePerson(person, other))) return false;
  }
  return handler.contains === undefined || matcher(handler.contains)(message.text);
}

// The same type and first fields as the webhook of hosted Apple Connect, so one receiver can serve both.
// The id is the same at each try and after a restart.
export function eventFor(handler, message, { now, contactNames } = {}) {
  return {
    id: `evt_${sha256(`${handler.id} ${message.guid}`).slice(0, 32)}`,
    type: message.reaction ? 'reactions.new' : 'messages.new',
    connectionId: 'local',
    newestMessageAt: message.date,
    countDelta: 1,
    observedAt: new Date(now).toISOString(),
    handlerId: handler.id,
    message,
    ...(contactNames && { contactNames }),
  };
}

// The signature of hosted Apple Connect: v1=<hex HMAC-SHA256(secret, timestamp + "." + body)>.
export const signature = (secret, timestamp, body) => `v1=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;

const secretName = (id) => `hook-${id}`;
export function secretOf(secrets, id) {
  let secret = secrets.get(secretName(id));
  if (!secret) { secret = `whsec_${randomToken(32)}`; secrets.set(secretName(id), secret); }
  return secret;
}
export const forgetSecret = (secrets, id) => secrets.delete(secretName(id));

// Both give { ok, result }. `result` is a few words without any content, so it can go in the log.
export async function post(url, event, secret, { now = Date.now(), timeoutMs = POST_MS } = {}) {
  const body = JSON.stringify(event);
  const timestamp = String(Math.floor(now / 1000));
  try {
    const response = await fetch(url, {
      method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'content-type': 'application/json', 'user-agent': 'Apple-Connect-Webhooks/1', 'figment-webhook-id': event.id,
        'figment-webhook-timestamp': timestamp, 'figment-webhook-signature': signature(secret, timestamp, body),
      },
    });
    response.body?.cancel().catch(() => {});
    return { ok: response.ok, result: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, result: error.name === 'TimeoutError' ? 'no answer in time' : `no connection${error.cause?.code ? ` (${error.cause.code})` : ''}` };
  }
}

// The event goes in on standard input, never in the command, so no text can change what runs.
export function run(handler, event, { timeoutMs = RUN_MS, output = 'ignore', onStart } = {}) {
  return new Promise((resolve) => {
    // Its own process group, so that a command that hangs ends together with what it started.
    const child = spawn('/bin/sh', ['-c', handler.run], {
      cwd: handler.cwd, env: { ...process.env, ...(handler.path && { PATH: handler.path }) }, stdio: ['pipe', output, output], detached: true,
    });
    let late = false;
    const end = (signal) => { try { process.kill(-child.pid, signal); } catch { /* it has ended */ } };
    const timer = setTimeout(() => { late = true; end('SIGKILL'); }, timeoutMs);
    if (child.pid) onStart?.(end);
    const done = (ok, result) => { clearTimeout(timer); resolve({ ok, result }); };
    child.on('error', (error) => done(false, `did not start (${error.code})`));
    child.on('exit', (code, signal) => done(code === 0, late ? 'stopped: it took too long' : code === null ? `ended by ${signal}` : `exit code ${code}`));
    child.stdin.on('error', () => {}); // a command may end without reading
    child.stdin.end(`${JSON.stringify(event)}\n`);
  });
}

// For people: "messages from +15550100001 that contain "invoice" → https://example.com/…". A web address can hold a key, so only its start shows.
export function describe(handler, chatName) {
  const direction = handler.direction ?? 'received';
  const people = handler.people?.join(', ');
  const who = people ? ` ${{ received: 'from', sent: 'to', both: 'with' }[direction]} ${people}` : { received: ' that you receive', sent: ' that you send', both: ', received and sent' }[direction];
  const url = handler.post && new URL(handler.post);
  const short = url && `${url.origin}${url.pathname === '/' && !url.search ? '' : '/…'}`;
  return `${handler.on}s${who}${handler.chat ? ` in ${chatName ?? handler.chat}` : ''}${handler.contains ? ` with "${handler.contains}"` : ''} → ${short ?? `run ${handler.run}`}`;
}
