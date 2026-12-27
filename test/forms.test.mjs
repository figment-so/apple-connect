// The pages take a form only from themselves.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BASE, CODE, field, header, newServer } from './helpers.mjs';

test('a form from another origin is refused on each page', async () => {
  const server = newServer();
  const bot = await server.connect({ services: ['messages'] });
  const send = await bot.tool('figment_send_message', { to: '+15550100001', text: 'hi', idempotencyKey: 'k' });
  const more = await bot.tool('figment_request_access', { scopes: ['notes:read'] });
  const allow = (await server.authorize(await server.register())).body;
  const csrfOf = async (path) => field((await server.request('GET', path)).body, 'csrf');
  const approve = server.pathOf(send.approvalUrl);
  const access = server.pathOf(more.approvalUrl);
  const forms = [
    ['/oauth/authorize', server.allowFields(allow, { code: CODE }), 302],
    [approve, { csrf: await csrfOf(approve), decision: 'approve', owner_code: CODE }, 200],
    [access, { csrf: await csrfOf(access), decision: 'allow', service: 'notes', owner_code: CODE }, 200],
  ];
  for (const [path, fields, good] of forms) {
    for (const origin of ['http://localhost:3000', 'https://evil.relay.example', 'null']) {
      assert.equal((await server.post(path, fields, { headers: { origin } })).status, 403, `${path} from ${origin}`);
    }
    assert.equal(server.sent.length, path === access ? 1 : 0);
    assert.equal((await server.post(path, fields, { headers: { origin: BASE } })).status, good, path);
  }
});

test('the pages let the browser name the origin of their own forms', async () => {
  const server = newServer();
  // With "no-referrer" a browser sends "Origin: null" for our own form too.
  assert.equal(header(await server.authorize(await server.register()), 'referrer-policy'), 'same-origin');
});
