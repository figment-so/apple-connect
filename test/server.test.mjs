// Outcome tests of the whole server: a pretend assistant connects, the owner allows, the assistant reads and sends.
// All data is synthetic (test/fixtures); the Messages app is a stand-in script.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.mjs';
import { createApple } from '../src/apple/index.mjs';
import { startHttp } from '../src/http.mjs';
import { hashOwnerCode, newOwnerCode } from '../src/owner.mjs';
import { openSecrets } from '../src/secrets.mjs';
import { openStore } from '../src/store.mjs';
import { buildFixtures } from './fixtures/build.mjs';

const dir = mkdtempSync(join(tmpdir(), 'apple-connect-server-'));
const sendLog = join(dir, 'osascript.log');
const ownerCode = newOwnerCode();
const CALLBACK = 'https://assistant.example/callback';
let base; let http; let store; let paths; let now = Date.now(); let notices = [];
const documents = {};

before(async () => {
  paths = buildFixtures(dir, { now: new Date() });
  process.env.FAKE_OSASCRIPT_LOG = sendLog;
  process.env.FAKE_OSASCRIPT_APPEND_DB = paths.messagesDb;
  store = openStore(join(dir, 'home'), () => now);
  store.config.ownerCode = hashOwnerCode(ownerCode);
  store.saveConfig();
  const app = createApp({
    store, secrets: openSecrets({ APPLE_CONNECT_SECRETS_FILE: join(dir, 'home', 'secrets.json') }),
    apple: createApple({ paths, region: 'US', osascriptBin: paths.osascriptBin }), clock: () => now, confirmWaitMs: 20,
    notify: (notice) => notices.push(notice),
    fetchDocument: async (url) => { if (!documents[url]) throw new Error('not found'); return documents[url]; },
  });
  http = await startHttp({ handle: app.handle });
  base = `http://127.0.0.1:${http.port}`;
});
after(async () => { await http.close(); rmSync(dir, { recursive: true, force: true }); });

const form = (fields) => new URLSearchParams(fields);
const sends = () => (existsSync(sendLog) ? readFileSync(sendLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const field = (page, name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1];

async function register(extra = {}) {
  const response = await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Test Bot', redirect_uris: [CALLBACK], ...extra }) });
  return { status: response.status, body: await response.json() };
}

// Walks the sign-in like an assistant plus its owner would. Returns tokens and the owner cookie.
async function connect({ clientId, services = ['messages', 'contacts', 'notes', 'reminders'], level = 'send', sendMode = 'approve', scope, code = ownerCode, cookie, redirectUri = CALLBACK } = {}) {
  const client = clientId ?? (await register()).body.client_id;
  const verifier = crypto.randomBytes(40).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const query = form({ response_type: 'code', client_id: client, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1', resource: `${base}/mcp`, ...(scope ? { scope } : {}) });
  const page = await fetch(`${base}/oauth/authorize?${query}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  const pageText = await page.text();
  if (page.status !== 200) return { page, pageText };
  const body = form({ request_id: field(pageText, 'request_id'), csrf: field(pageText, 'csrf'), decision: 'allow', messages_level: level, send_mode: sendMode, ...(cookie ? {} : { owner_code: code }) });
  for (const service of services) body.append('service', service);
  const decided = await fetch(`${base}/oauth/authorize`, { method: 'POST', body, redirect: 'manual', headers: cookie ? { cookie } : {} });
  if (decided.status !== 302) return { page, pageText, decided, decidedText: await decided.text() };
  const back = new URL(decided.headers.get('location'));
  const token = await fetch(`${base}/oauth/token`, { method: 'POST', body: form({ grant_type: 'authorization_code', code: back.searchParams.get('code'), code_verifier: verifier, client_id: client, redirect_uri: redirectUri }) });
  return { client, pageText, back, verifier, tokens: await token.json(), tokenStatus: token.status, cookie: decided.headers.get('set-cookie')?.split(';')[0] };
}

let rpcId = 0;
async function rpc(token, method, params, headers = {}) {
  const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  return { status: response.status, body: response.status === 202 ? null : await response.json() };
}
const tool = async (token, name, args = {}) => (await rpc(token, 'tools/call', { name, arguments: args })).body.result;

test('an assistant finds the sign-in from the 401 answer', async () => {
  const response = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 401);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(response.headers.get('www-authenticate'))[1];
  const resource = await (await fetch(metadataUrl)).json();
  assert.equal(resource.resource, `${base}/mcp`);
  const server = await (await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  assert.equal(server.issuer, base);
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  assert.equal(server.client_id_metadata_document_supported, true);
  for (const key of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) assert.ok(server[key].startsWith(base));
});

test('a request under a false host name is refused', async () => {
  const status = await new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port: http.port, path: '/', headers: { host: 'evil.example' } }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject).end();
  });
  assert.equal(status, 421);
});

test('the Allow page needs the owner code; a wrong code gives nothing', async () => {
  const wrong = await connect({ code: 'AAAA-BBBB-CCCC' });
  assert.equal(wrong.decided.status, 403);
  assert.match(wrong.decidedText, /owner code is not right/);
  assert.equal(Object.keys(store.state.grants).length, 0);
});

test('Deny returns to the assistant with access_denied and gives no access', async () => {
  const { body } = await register();
  const query = form({ response_type: 'code', client_id: body.client_id, redirect_uri: CALLBACK, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', state: 'abc' });
  const page = await (await fetch(`${base}/oauth/authorize?${query}`)).text();
  const denied = await fetch(`${base}/oauth/authorize`, { method: 'POST', redirect: 'manual', body: form({ request_id: field(page, 'request_id'), csrf: field(page, 'csrf'), decision: 'deny' }) });
  const back = new URL(denied.headers.get('location'));
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get('error'), 'access_denied');
  assert.equal(back.searchParams.get('state'), 'abc');
});

test('a return address that the assistant did not register is refused on the page, with no redirect', async () => {
  const { body } = await register();
  const query = form({ response_type: 'code', client_id: body.client_id, redirect_uri: 'https://thief.example/cb', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' });
  const response = await fetch(`${base}/oauth/authorize?${query}`, { redirect: 'manual' });
  assert.equal(response.status, 400);
  assert.equal((await register({ redirect_uris: ['http://example.com/cb'] })).status, 400);
  assert.equal((await register({ redirect_uris: ['javascript:alert(1)'] })).status, 400);
});

test('full road: allow, read every app, send with approval, never send twice', async () => {
  const session = await connect();
  assert.equal(session.tokenStatus, 200);
  assert.equal(session.back.searchParams.get('state'), 'st-1');
  assert.equal(session.back.searchParams.get('iss'), base);
  assert.match(session.pageText, /Test Bot/);
  assert.match(session.pageText, /assistant\.example/);
  const token = session.tokens.access_token;

  const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  assert.match(init.body.result.instructions, /messages:send/);
  const notification = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.equal(notification.status, 202);
  assert.equal((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status, 405);

  const list = await rpc(token, 'tools/list');
  const names = list.body.result.tools.map((entry) => entry.name);
  assert.ok(names.includes('figment_send_message') && names.includes('figment_list_reminders'));
  assert.equal(names.length, 18);

  const conversations = await tool(token, 'figment_list_conversations', { page: { limit: 10 } });
  assert.equal(conversations.isError, undefined);
  const group = conversations.structuredContent.data.find((row) => row.isGroup);
  assert.equal(group.displayName, 'Camping Trip');
  assert.equal(conversations.structuredContent.contactNames['+15550100001'].includes('Alex'), true);

  const messages = await tool(token, 'figment_list_messages', { chatGuid: 'iMessage;-;+15550100001', page: { limit: 5 } });
  assert.ok(messages.structuredContent.data.length > 0);
  assert.equal(JSON.parse(messages.content[0].text).data.length, messages.structuredContent.data.length);
  const person = await tool(token, 'figment_find_person', { person: 'Alex' });
  assert.ok(person.structuredContent.data.some((row) => row.chatGuid === 'iMessage;-;+15550100001'));
  assert.ok((await tool(token, 'figment_list_contacts', { query: 'kim' })).structuredContent.data.length >= 1);
  const notes = await tool(token, 'figment_search_notes', { query: 'rye' });
  assert.equal(notes.structuredContent.data[0].title, 'Rye bread');
  assert.match((await tool(token, 'figment_get_note', { noteId: notes.structuredContent.data[0].id })).structuredContent.data.body, /230 degrees/);
  assert.ok((await tool(token, 'figment_list_reminders', {})).structuredContent.data.length >= 1);
  const status = await tool(token, 'figment_get_account_status');
  assert.equal(status.structuredContent.services.messages.ready, true);
  assert.equal((await tool(token, 'figment_get_messages_connection')).structuredContent.sending, 'approve_each');

  // Bad arguments are told in a plain sentence.
  const bad = await rpc(token, 'tools/call', { name: 'figment_list_messages', arguments: { chat: 'x' } });
  assert.equal(bad.body.error.code, -32602);
  assert.match(bad.body.error.message, /chat is not a known field/);

  // Send: nothing leaves before the owner taps Send.
  const send = { chatGuid: 'iMessage;-;+15550100001', text: 'See you at 7 — it\'s "on" 100% 🍞', idempotencyKey: 'key-1' };
  const asked = (await tool(token, 'figment_send_message', send)).structuredContent;
  assert.equal(asked.state, 'approval_required');
  assert.ok(asked.approvalUrl.startsWith(`${base}/approve/ap_`));
  assert.equal(sends().length, 0);
  assert.equal(notices.length, 1);
  assert.equal((await tool(token, 'figment_get_send_status', { idempotencyKey: 'key-1' })).structuredContent.state, 'approval_required');

  const page = await (await fetch(asked.approvalUrl, { headers: { cookie: session.cookie } })).text();
  assert.match(page, /See you at 7/);
  assert.doesNotMatch(page, /owner_code/); // the cookie from Allow is enough
  const noOwner = await fetch(asked.approvalUrl, { method: 'POST', body: form({ csrf: field(page, 'csrf'), decision: 'approve' }) });
  assert.equal(noOwner.status, 403); // a stranger with the link cannot approve
  assert.equal(sends().length, 0);
  const approved = await fetch(asked.approvalUrl, { method: 'POST', headers: { cookie: session.cookie }, body: form({ csrf: field(page, 'csrf'), decision: 'approve' }) });
  assert.match(await approved.text(), /Sent/);
  assert.equal(sends().length, 1);
  assert.deepEqual(sends()[0].slice(-2), [send.chatGuid, send.text]); // the text is an argument, never part of the script
  const sent = (await tool(token, 'figment_get_send_status', { idempotencyKey: 'key-1' })).structuredContent;
  assert.equal(sent.state, 'submitted');
  assert.ok(sent.messageGuid);

  // The same key again sends nothing; the same key with other text is refused.
  await fetch(asked.approvalUrl, { method: 'POST', headers: { cookie: session.cookie }, body: form({ csrf: field(page, 'csrf'), decision: 'approve' }) });
  assert.equal((await tool(token, 'figment_send_message', send)).structuredContent.state, 'submitted');
  assert.equal((await tool(token, 'figment_send_message', { ...send, text: 'other' })).structuredContent.error, 'idempotency_conflict');
  assert.equal(sends().length, 1);
  assert.equal(store.state.sends[Object.keys(store.state.sends)[0]].text, undefined); // no message text is kept after the send

  // The owner can say no.
  const second = (await tool(token, 'figment_send_message', { to: '(555) 010-0002', text: 'hello', idempotencyKey: 'key-2' })).structuredContent;
  const secondPage = await (await fetch(second.approvalUrl, { headers: { cookie: session.cookie } })).text();
  assert.match(secondPage, /\+15550100002/);
  await fetch(second.approvalUrl, { method: 'POST', headers: { cookie: session.cookie }, body: form({ csrf: field(secondPage, 'csrf'), decision: 'deny' }) });
  assert.equal((await tool(token, 'figment_get_send_status', { idempotencyKey: 'key-2' })).structuredContent.state, 'denied');
  assert.equal(sends().length, 1);
});

test('"send without asking" sends at once, to a new person too', async () => {
  const before = sends().length;
  const { tokens } = await connect({ sendMode: 'auto' });
  assert.equal((await tool(tokens.access_token, 'figment_get_messages_connection')).structuredContent.sending, 'without_asking');
  const result = (await tool(tokens.access_token, 'figment_send_message', { to: 'new.person@example.com', text: 'hi there', idempotencyKey: 'auto-1' })).structuredContent;
  assert.equal(result.state, 'submitted');
  assert.equal(sends().length, before + 1);
  assert.deepEqual(sends().at(-1).slice(-2), ['new.person@example.com', 'hi there']);
  // A person with an SMS conversation and no service named: the message goes on in that conversation.
  await tool(tokens.access_token, 'figment_send_message', { to: '+1 (555) 010-0003', text: 'by sms', idempotencyKey: 'auto-3' });
  assert.deepEqual(sends().at(-1).slice(-2), ['SMS;-;+15550100003', 'by sms']);
  assert.match(sends().at(-1).join(' '), /to chat id/);
  // Another person whose number ends in the same 10 digits has a conversation. It is never used.
  execFileSync('/usr/bin/sqlite3', [paths.messagesDb, `INSERT INTO handle (id, service) VALUES ('+445550100009', 'iMessage');
    INSERT INTO chat (guid, style, chat_identifier, service_name) VALUES ('iMessage;-;+445550100009', 45, '+445550100009', 'iMessage');
    INSERT INTO chat_handle_join (chat_id, handle_id) SELECT c.ROWID, h.ROWID FROM chat c, handle h WHERE c.chat_identifier = '+445550100009' AND h.id = '+445550100009';`]);
  const other = (await tool(tokens.access_token, 'figment_send_message', { to: '+1 555 010 0009', text: 'not for the UK', idempotencyKey: 'auto-4' })).structuredContent;
  assert.deepEqual(sends().at(-1).slice(-2), ['+15550100009', 'not for the UK']);
  assert.doesNotMatch(sends().at(-1).join(' '), /445550100009|to chat id/);
  assert.equal(other.to, '+15550100009');
  assert.equal(other.state, 'submitted');
  // Reading with a full number finds only that person.
  const found = async (person) => (await tool(tokens.access_token, 'figment_find_person', { person })).structuredContent.data.map((row) => row.chatGuid ?? row.guid);
  assert.ok(!(await found('+15550100009')).includes('iMessage;-;+445550100009'));
  assert.ok((await found('+445550100009')).includes('iMessage;-;+445550100009'));
  const both = await tool(tokens.access_token, 'figment_send_message', { to: '+15550100002', chatGuid: 'x', text: 'a', idempotencyKey: 'auto-2' });
  assert.equal(both.structuredContent.error, 'invalid_arguments');
});

test('a failed send says "not sent" with the fix, and does not try again', async () => {
  const { tokens } = await connect({ sendMode: 'auto' });
  const before = sends().length;
  process.env.FAKE_OSASCRIPT_FAIL = '1743';
  try {
    const result = (await tool(tokens.access_token, 'figment_send_message', { to: '+15550100002', text: 'blocked', idempotencyKey: 'fail-1' })).structuredContent;
    assert.equal(result.state, 'failed');
    assert.equal(result.delivery, 'not_sent');
    assert.match(result.hint, /Automation/);
  } finally { delete process.env.FAKE_OSASCRIPT_FAIL; }
  assert.equal((await tool(tokens.access_token, 'figment_send_message', { to: '+15550100002', text: 'blocked', idempotencyKey: 'fail-1' })).structuredContent.state, 'failed');
  assert.equal(sends().length, before + 1);
});

test('a bot gets only what the owner switched on, and can ask for more', async () => {
  const session = await connect({ services: ['messages'], level: 'read' });
  const token = session.tokens.access_token;
  assert.equal(session.tokens.scope, 'messages:read');
  assert.equal((await tool(token, 'figment_list_contacts')).structuredContent.error, 'scope_required');
  assert.equal((await tool(token, 'figment_send_message', { to: '+15550100002', text: 'x', idempotencyKey: 'k' })).structuredContent.error, 'scope_required');
  assert.equal((await tool(token, 'figment_list_conversations')).structuredContent.contactNames, undefined);
  assert.match((await tool(token, 'figment_find_person', { person: 'Alex' })).structuredContent.note, /Contacts access/);

  const asked = (await tool(token, 'figment_request_access', { scopes: ['contacts:read', 'messages:send'], reason: 'to text Alex' })).structuredContent;
  assert.equal(asked.state, 'approval_required');
  const page = await (await fetch(asked.approvalUrl)).text();
  assert.match(page, /to text Alex/);
  assert.match(page, /owner_code/);
  const body = form({ csrf: field(page, 'csrf'), decision: 'allow', owner_code: ownerCode, messages_level: 'send', send_mode: 'approve' });
  body.append('service', 'contacts'); body.append('service', 'messages');
  assert.equal((await fetch(asked.approvalUrl, { method: 'POST', body })).status, 200);
  assert.equal((await tool(token, 'figment_get_access_request', { requestId: asked.requestId })).structuredContent.state, 'approved');
  // Works on the next call, with the same token.
  assert.equal((await tool(token, 'figment_list_contacts')).isError, undefined);
  assert.equal((await tool(token, 'figment_send_message', { to: '+15550100002', text: 'x', idempotencyKey: 'k' })).structuredContent.state, 'approval_required');
  assert.equal((await tool(token, 'figment_list_notes')).structuredContent.error, 'scope_required');
});

test('tokens: a code works once, a refresh token is exchanged, an old one ends the access', async () => {
  const session = await connect();
  const again = await fetch(`${base}/oauth/token`, { method: 'POST', body: form({ grant_type: 'authorization_code', code: session.back.searchParams.get('code'), code_verifier: session.verifier, client_id: session.client }) });
  assert.equal(again.status, 400);
  assert.equal((await rpc(session.tokens.access_token, 'tools/list')).status, 401); // the reused code ended its tokens

  const fresh = await connect();
  const refresh = async (value) => { const r = await fetch(`${base}/oauth/token`, { method: 'POST', body: form({ grant_type: 'refresh_token', refresh_token: value, client_id: fresh.client }) }); return { status: r.status, body: await r.json() }; };
  const first = await refresh(fresh.tokens.refresh_token);
  assert.equal(first.status, 200);
  assert.notEqual(first.body.refresh_token, fresh.tokens.refresh_token);
  assert.equal((await refresh(fresh.tokens.refresh_token)).status, 200); // a lost answer may be asked for again within a minute
  now += 5 * 60_000;
  assert.equal((await refresh(fresh.tokens.refresh_token)).status, 400);
  assert.equal((await refresh(first.body.refresh_token)).status, 400); // and the access is over
  now += 2 * 3600_000;
  assert.equal((await rpc(first.body.access_token, 'tools/list')).status, 401);

  const wrongVerifier = await connect();
  assert.equal(wrongVerifier.tokenStatus, 200);
  const stolen = await register();
  assert.equal((await fetch(`${base}/oauth/token`, { method: 'POST', body: form({ grant_type: 'authorization_code', code: 'nope', code_verifier: 'v'.repeat(43), client_id: stolen.body.client_id }) })).status, 400);
});

test('the stateless protocol version works without a handshake', async () => {
  const { tokens } = await connect();
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
  const discover = await rpc(tokens.access_token, 'server/discover', { _meta: meta }, { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' });
  assert.equal(discover.body.result.resultType, 'complete');
  assert.ok(discover.body.result.supportedVersions.includes('2026-07-28'));
  assert.equal(discover.body.result.cacheScope, 'private');
  const list = await rpc(tokens.access_token, 'tools/list', { _meta: meta });
  assert.equal(list.body.result.resultType, 'complete');
  assert.ok(list.body.result.ttlMs > 0);
  const call = await rpc(tokens.access_token, 'tools/call', { name: 'figment_list_reminder_lists', arguments: {}, _meta: meta });
  assert.equal(call.body.result.resultType, 'complete');
  const unknown = await rpc(tokens.access_token, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error.code, -32022);
  assert.ok(unknown.body.error.data.supported.includes('2025-11-25'));
});

test('an assistant that names itself with an https address (client id document) can connect', async () => {
  const id = 'https://bot.example/oauth/client.json';
  documents[id] = { client_id: id, client_name: 'Document Bot', redirect_uris: [CALLBACK, 'http://127.0.0.1/callback'] };
  const session = await connect({ clientId: id });
  assert.match(session.pageText, /Document Bot/);
  assert.equal(session.tokenStatus, 200);
  // A command-line assistant comes back on a port of its choice.
  const local = await connect({ clientId: id, redirectUri: 'http://127.0.0.1:53121/callback' });
  assert.equal(local.tokenStatus, 200);
  const unknown = await connect({ clientId: 'https://nobody.example/client.json' });
  assert.equal(unknown.page.status, 400);
});

test('while the server runs, only the server writes the files', async () => {
  const { tokens } = await connect();
  assert.equal((await rpc(tokens.access_token, 'tools/list')).status, 200);
  const other = openStore(join(dir, 'home'));
  for (const id of Object.keys(other.state.grants)) delete other.state.grants[id];
  assert.throws(() => other.save(), /already runs/); // commands ask the server: see one-owner.test.mjs
  assert.equal((await rpc(tokens.access_token, 'tools/list')).status, 200);
});
