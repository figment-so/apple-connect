// One owner of the files: while the server runs, only the server writes them.
// The small commands (remove a bot, new owner code) ask it over a local address that only
// this user can find: the port and a key are in a file that only this user may read.
// When no server runs, the command makes the same change itself, under the same lock.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { openStore, readJson, writeJson } from './store.mjs';
import { randomToken, safeEqual } from './util.mjs';

const controlFile = (dir) => path.join(dir, 'control.json');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function dropGrant(state, id) {
  if (state.grants[id]) state.grants[id].removed = true; // tells a send that is on its way
  delete state.grants[id];
  for (const table of ['tokens', 'codes']) {
    for (const [key, row] of Object.entries(state[table])) if (row.grantId === id) delete state[table][key];
  }
}

function applyChange(store, change) {
  if (change.kind === 'remove-bot') dropGrant(store.state, change.id);
  else if (change.kind === 'send-mode' && ['approve', 'auto'].includes(change.mode)) {
    for (const id of change.ids) if (store.state.grants[id]) store.state.grants[id].sendMode = change.mode;
  } else if (change.kind === 'owner-code' && change.ownerCode?.salt && change.ownerCode?.hash) {
    store.config.ownerCode = change.ownerCode;
    store.saveConfig();
    return;
  } else if (change.kind === 'figment') {
    store.config.figment = change.link ?? null;
    store.saveConfig();
    return;
  } else throw new Error('Unknown change.');
  store.save();
}

// Runs beside the server. `reach` says how the Mac is reached now; the status command shows it.
// `onChange` tells the server about a change that it must act on.
export async function startControl({ store, reach, onChange = () => {} }) {
  const key = randomToken(32);
  const server = http.createServer((request, response) => {
    const answer = (status, body) => response.writeHead(status, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify(body));
    if (!safeEqual(request.headers.authorization ?? '', `Bearer ${key}`)) { request.resume(); answer(401, {}); return; }
    if (request.method !== 'POST') { answer(200, reach); return; }
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      try {
        const change = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        applyChange(store, change);
        onChange(change);
        answer(200, {});
      } catch (error) { answer(400, { error: error.message }); }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  writeJson(controlFile(store.dir), { port: server.address().port, key });
  return {
    close() {
      fs.rmSync(controlFile(store.dir), { force: true });
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

// Asks the running server. Null: no server answered (the file can be left over from a crash).
async function askServer(dir, change) {
  const found = readJson(controlFile(dir), null);
  if (!found) return null;
  const response = await fetch(`http://127.0.0.1:${found.port}/`, {
    headers: { authorization: `Bearer ${found.key}` }, ...(change ? { method: 'POST', body: JSON.stringify(change) } : {}),
  }).catch(() => null);
  if (!response || response.status === 401) return null;
  const body = await response.json().catch(() => null);
  if (body?.error) throw new Error(body.error);
  return response.ok ? body : null;
}

export const runningServer = (dir) => askServer(dir);

export async function makeChange(dir, change) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const store = openStore(dir);
    if (store.own()) {
      try { applyChange(store, change); } finally { store.release(); }
      return;
    }
    if (await askServer(dir, change)) return;
    await pause(100); // the server starts or stops now, or another command writes
  }
  throw new Error('Apple Connect is busy on this Mac. Try again when the setup is done.');
}
