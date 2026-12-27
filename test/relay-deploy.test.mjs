import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WRANGLER, deployedUrl, newRelayName, removeRelay } from '../src/relay-deploy.mjs';
import { newDir } from './helpers.mjs';

test('each setup gets a relay name of its own, so no other Worker is replaced', () => {
  const names = new Set(Array.from({ length: 50 }, newRelayName));
  assert.equal(names.size, 50);
  for (const name of names) assert.match(name, /^apple-connect-[0-9a-f]{6}$/);
});

test("Cloudflare's tool runs in one exact version, the one of the relay tests", () => {
  const tested = JSON.parse(readFileSync(new URL('../relay/package.json', import.meta.url), 'utf8')).devDependencies.wrangler;
  assert.match(WRANGLER, /^wrangler@\d+\.\d+\.\d+$/);
  assert.equal(WRANGLER, `wrangler@${tested}`);
});

test('the address comes from what the deploy wrote', () => {
  const line = JSON.stringify({ type: 'deploy', targets: ['https://apple-connect-0a1b2c.someone.workers.dev'] });
  assert.equal(deployedUrl(`{"type":"other"}\nnot json\n${line}\n`), 'https://apple-connect-0a1b2c.someone.workers.dev');
  assert.equal(deployedUrl(''), null);
});

test('a remove that fails after the delete counts as done only when the address has no Worker', { skip: Number(process.versions.node.split('.')[0]) < 22 }, async () => {
  const dir = newDir();
  writeFileSync(join(dir, 'npx'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'npx'), 0o755);
  const remove = (status, body) => removeRelay({
    name: 'x', url: 'https://x.example.workers.dev', env: { PATH: `${dir}:/bin` }, tries: 2, waitMs: 1, fetch: async () => new Response(body, { status }),
  });
  await remove(404, 'no Worker here');
  await assert.rejects(remove(200, '{"ok":true,"mac":"offline"}'), /code 1/);
  await assert.rejects(remove(530, 'Cloudflare has a fault'), /code 1/);
});
