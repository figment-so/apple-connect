// When the owner code is asked, and that strangers cannot lock the owner out.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startHttp } from '../src/http.mjs';
import { CODE, field, newServer } from './helpers.mjs';

test('a new assistant needs the owner code, also in a browser that gave it before', async () => {
  const server = newServer();
  const { cookie } = await server.connect();
  const page = (await server.authorize(await server.register(), { headers: { cookie } })).body;
  assert.match(page, /name="owner_code"/);
  const refused = await server.post('/oauth/authorize', server.allowFields(page), { headers: { cookie } });
  assert.equal(refused.status, 403);
  assert.equal(Object.keys(server.store.state.grants).length, 1);
  const allowed = await server.post('/oauth/authorize', server.allowFields(page, { code: CODE }), { headers: { cookie } });
  assert.equal(allowed.status, 302);
});

test('more access needs the owner code; one message needs only the cookie', async () => {
  const server = newServer();
  const bot = await server.connect({ services: ['messages'] });
  const headers = { cookie: bot.cookie };
  const asked = await bot.tool('figment_request_access', { scopes: ['contacts:read'] });
  const path = server.pathOf(asked.approvalUrl);
  const page = (await server.request('GET', path, { headers })).body;
  assert.match(page, /name="owner_code"/);
  const fields = { csrf: field(page, 'csrf'), decision: 'allow', service: 'contacts' };
  assert.equal((await server.post(path, fields, { headers })).status, 403);
  assert.equal((await bot.tool('figment_get_access_request', { requestId: asked.requestId })).state, 'approval_required');
  assert.equal((await server.post(path, { ...fields, owner_code: CODE }, { headers })).status, 200);
  assert.equal((await bot.tool('figment_get_access_request', { requestId: asked.requestId })).state, 'approved');

  const send = await bot.tool('figment_send_message', { to: '+15550100001', text: 'hi', idempotencyKey: 'k' });
  const approval = (await server.request('GET', server.pathOf(send.approvalUrl), { headers })).body;
  assert.doesNotMatch(approval, /name="owner_code"/);
  await server.post(server.pathOf(send.approvalUrl), { csrf: field(approval, 'csrf'), decision: 'approve' }, { headers });
  assert.equal(server.sent.length, 1);
});

test('a second tap on Allow gives one access, not two', async () => {
  const server = newServer();
  const page = (await server.authorize(await server.register())).body;
  const fields = server.allowFields(page, { code: CODE });
  const answers = await Promise.all([server.post('/oauth/authorize', fields), server.post('/oauth/authorize', fields)]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [302, 400]);
});

test('wrong codes from many addresses do not lock the owner out; one address has a limit', async () => {
  const server = newServer();
  const page = (await server.authorize(await server.register())).body;
  const wrong = (ip) => server.post('/oauth/authorize', server.allowFields(page, { code: 'WRONGWRONG22' }), { ip });
  await Promise.all(Array.from({ length: 60 }, (_, index) => wrong(`203.0.113.${index}`)));
  assert.equal((await server.connect({ ip: '192.0.2.1' })).decided.status, 302);

  // At once, and from one home network: still at most 5 tries.
  const tries = await Promise.all(Array.from({ length: 8 }, (_, index) => wrong(`2001:db8:1:2::${index + 1}`)));
  assert.equal(tries.filter((answer) => /Too many wrong codes/.test(answer.body)).length, 3);
});

test('an own tunnel hides who calls: a stranger there cannot lock the owner out', async () => {
  const server = newServer();
  const page = (await server.authorize(await server.register(), { ip: '127.0.0.1' })).body;
  for (let index = 0; index < 6; index += 1) await server.post('/oauth/authorize', server.allowFields(page, { code: 'WRONGWRONG22' }), { ip: '127.0.0.1' });
  assert.equal((await server.connect({ ip: '127.0.0.1' })).decided.status, 302);
});

test('a caller can name its own address only through the Cloudflare trial tunnel', async () => {
  const seen = async (options) => {
    let ip;
    const http = await startHttp({ handle: async (request) => { ip = request.remoteIp; return { status: 200, body: '' }; }, ...options });
    await fetch(`http://127.0.0.1:${http.port}/`, { headers: { 'cf-connecting-ip': '203.0.113.9', 'x-real-ip': '203.0.113.8', 'x-forwarded-for': '203.0.113.7', connection: 'close' } });
    await http.close();
    return ip;
  };
  assert.equal(await seen({}), '127.0.0.1');
  assert.equal(await seen({ behindCloudflare: true }), '203.0.113.9');
});
