// A server in this process with a pretend Mac behind it, and an assistant that calls it.
// No real app, no network: requests go straight to app.handle().
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.mjs';
import { hashOwnerCode } from '../src/owner.mjs';
import { openStore } from '../src/store.mjs';

export const CODE = 'ABCD-EFGH-JKLM';
export const BASE = 'https://relay.example';
export const CALLBACK = 'https://assistant.example/cb';
const VERIFIER = 'v'.repeat(50);
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

const dirs = [];
process.on('exit', () => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
export function newDir() {
  dirs.push(mkdtempSync(join(tmpdir(), 'apple-connect-test-')));
  return dirs.at(-1);
}
export const field = (page, name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1];
export const header = (response, name) => response.headers.find(([key]) => key === name)?.[1];

export function newServer({ apple = {}, ...options } = {}) {
  const dir = newDir();
  const time = { now: Date.now() };
  const clock = () => time.now;
  const store = openStore(dir, clock);
  store.config = { mode: 'relay', publicUrl: BASE, ownerCode: hashOwnerCode(CODE) };
  store.saveConfig();
  store.save();
  const secrets = {};
  const sent = [];
  const lines = [];
  const app = createApp({
    store, clock, confirmWaitMs: 1, log: (line) => lines.push(line),
    secrets: { get: (name) => secrets[name] ?? null, set: (name, value) => { secrets[name] = value; } },
    apple: {
      normalizeRecipient: (value) => value, fullNumber: (value) => value, maxRowId: async () => 1, sendText: async (message) => { sent.push(message); },
      findSent: async () => null, getStatus: async () => null, getChat: async () => null, chatsForHandles: async () => [],
      nameIndex: async () => ({ lookupExact: () => null }), chatsWithExactly: async () => [], listConversations: async () => ({ data: [], hasMore: false }), ...apple,
    },
    ...options,
  });

  const request = (method, path, { body = '', headers = {}, ip = '198.51.100.7' } = {}) => app.handle({
    method, path, headers, body: Buffer.from(String(body)), remoteIp: ip, via: 'relay',
  });
  const post = (path, fields, { headers = {}, ...rest } = {}) => request('POST', path, { body: new URLSearchParams(fields), headers: { ...FORM, ...headers }, ...rest });
  const register = async (extra = {}, rest = {}) => JSON.parse((await request('POST', '/oauth/register', {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Test Bot', redirect_uris: [CALLBACK], ...extra }), ...rest,
  })).body).client_id;
  const authorize = (clientId, { state = 's', ...rest } = {}) => request('GET', `/oauth/authorize?${new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: 'S256', state,
  })}`, rest);
  const allowFields = (page, fields = {}) => [
    ['request_id', field(page, 'request_id')], ['csrf', field(page, 'csrf')], ['decision', 'allow'],
    ...(fields.services ?? ['messages', 'contacts', 'notes', 'reminders']).map((name) => ['service', name]),
    ['send_mode', fields.sendMode ?? 'approve'], ...(fields.code === undefined ? [] : [['owner_code', fields.code]]),
  ];
  // The whole sign-in. Returns the token, the owner's cookie and a way to call tools.
  async function connect({ code = CODE, sendMode, services, ...rest } = {}) {
    const clientId = await register();
    const page = (await authorize(clientId, rest)).body;
    const decided = await post('/oauth/authorize', allowFields(page, { code, sendMode, services }), rest);
    if (decided.status !== 302) return { page, decided };
    const back = new URL(header(decided, 'location'));
    const token = JSON.parse((await post('/oauth/token', { grant_type: 'authorization_code', code: back.searchParams.get('code'), client_id: clientId, code_verifier: VERIFIER })).body).access_token;
    const mcp = (name, args = {}) => request('POST', '/mcp', {
      headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const tool = async (name, args) => JSON.parse((await mcp(name, args)).body).result.structuredContent;
    return { page, decided, token, mcp, tool, cookie: header(decided, 'set-cookie')?.split(';')[0] };
  }
  const onDisk = () => readFileSync(join(dir, 'state.json'), 'utf8');
  const pathOf = (url) => new URL(url).pathname;
  return { dir, store, time, sent, lines, request, post, register, authorize, allowFields, connect, onDisk, pathOf };
}
