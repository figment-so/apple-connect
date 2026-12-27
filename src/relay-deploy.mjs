// Puts the relay (relay/) into the user's own Cloudflare account with Cloudflare's tool, wrangler.
// wrangler asks for the sign-in in the browser by itself; an API token in the environment works too
// (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELAY_DIR = fileURLToPath(new URL('../relay/', import.meta.url));
// One exact version, the one that the relay tests ran with (relay/package.json).
export const WRANGLER = 'wrangler@4.177.0';

// A name of its own for each setup, so a Worker that is already in the account is never replaced.
export const newRelayName = () => `apple-connect-${randomBytes(3).toString('hex')}`;

function needNode() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    throw new Error(`Cloudflare's tool needs Node 22.19 or newer; this is Node ${process.versions.node}. Update Node (brew install node), or choose "Try now".`);
  }
}

const wranglerEnv = (env) => ({ ...env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' });

const run = (args, options) => new Promise((resolve, reject) => {
  const child = spawn('npx', ['--yes', WRANGLER, ...args], { stdio: 'inherit', ...options });
  child.on('error', reject);
  child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Cloudflare's tool stopped with code ${code}. Nothing was changed on this Mac.`))));
});

// A copy in a private temp folder: the secret file and wrangler's own files never land in the project.
function workFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apple-connect-relay-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.copyFileSync(path.join(RELAY_DIR, 'src', 'index.js'), path.join(dir, 'src', 'index.js'));
  fs.copyFileSync(path.join(RELAY_DIR, 'wrangler.jsonc'), path.join(dir, 'wrangler.jsonc'));
  return dir;
}

export function deployedUrl(outputText) {
  for (const line of outputText.split('\n').filter(Boolean)) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const target = entry.type === 'deploy' && (entry.targets ?? []).find((value) => /^https:\/\/[a-z0-9.-]+\.workers\.dev\/?$/.test(value));
    if (target) return target.replace(/\/$/, '');
  }
  return null;
}

export async function deployRelay({ name, secret, env = process.env }) {
  needNode();
  const dir = workFolder();
  try {
    const secrets = path.join(dir, 'secrets.json');
    const output = path.join(dir, 'output.jsonl');
    fs.writeFileSync(secrets, JSON.stringify({ RELAY_SECRET: secret }), { mode: 0o600 });
    await run(['deploy', '--name', name, '--secrets-file', secrets], { cwd: dir, env: { ...wranglerEnv(env), WRANGLER_OUTPUT_FILE_PATH: output } });
    const url = deployedUrl(fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '');
    if (!url) throw new Error('The relay is deployed, but Cloudflare did not give its workers.dev address. Open Workers & Pages in the Cloudflare dashboard, turn on the workers.dev address, and run the setup again.');
    return url;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The relay always answers 200 here. A workers.dev address without a Worker answers 404.
async function isGone(url, { fetch, tries, waitMs }) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const gone = await fetch(`${url}/__relay/health`, { signal: AbortSignal.timeout(10_000) })
      .then((response) => response.status === 404, () => false);
    if (gone) return true;
  }
  return false;
}

// After the delete, wrangler also looks for old KV data. An API token without that right makes it stop
// with an error, although the Worker is gone. So the address decides.
export async function removeRelay({ name, url, env = process.env, fetch = globalThis.fetch, tries = 5, waitMs = 2000 }) {
  needNode();
  const dir = workFolder();
  try {
    await run(['delete', '--name', name, '--force'], { cwd: dir, env: wranglerEnv(env) });
  } catch (error) {
    if (!url || !(await isGone(url, { fetch, tries, waitMs }))) throw error;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
