// The command line: setup, start, and a few small commands to manage bots.
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';
import { createApple } from './apple/index.mjs';
import { regionOf } from './apple/util.mjs';
import { makeChange, runningServer, startControl } from './control.mjs';
import { createEvents } from './events.mjs';
import { ON_FLAGS, addHandler, dropHandlerSecrets, handlerCommand } from './handler-commands.mjs';
import { readHandlers } from './handlers.mjs';
import { TOO_OLD, connectFigment, leave, pair, siteOf } from './figment/link.mjs';
import { APPS } from './figment/reads.mjs';
import { startHttp } from './http.mjs';
import { createIcons } from './icons.mjs';
import { hashOwnerCode, newOwnerCode } from './owner.mjs';
import { deployRelay, newRelayName, removeRelay } from './relay-deploy.mjs';
import { startRelayClient } from './relay-client.mjs';
import { openSecrets } from './secrets.mjs';
import { RUNS_ALREADY, homeDir, openStore } from './store.mjs';
import { MINUTE, VERSION, randomToken } from './util.mjs';

const DEFAULT_PORT = 47600;
const REPO = 'https://github.com/figment-so/apple-connect';
const out = (line = '') => process.stdout.write(`${line}\n`);
const bold = (text) => (process.stdout.isTTY ? `\x1b[1m${text}\x1b[0m` : text);
const dim = (text) => (process.stdout.isTTY ? `\x1b[2m${text}\x1b[0m` : text);

const TERMINALS = { Apple_Terminal: 'Terminal', 'iTerm.app': 'iTerm', vscode: 'Visual Studio Code', ghostty: 'Ghostty', WarpTerminal: 'Warp', WezTerm: 'WezTerm', kitty: 'kitty', Hyper: 'Hyper' };
const terminalName = () => TERMINALS[process.env.TERM_PROGRAM] ?? 'your terminal app';

const VALUE_FLAGS = ['port', 'public-url', 'mode', 'name', 'apps', 'sending', ...ON_FLAGS];
function parseArgs(argv) {
  const flags = {};
  const words = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) { words.push(arg); continue; }
    const [, name, inline] = /^([^=]*)(?:=(.*))?$/s.exec(arg.slice(2));
    let value = true;
    if (inline !== undefined) value = inline;
    else if (argv[index + 1] !== undefined && !argv[index + 1].startsWith('--') && VALUE_FLAGS.includes(name)) value = argv[index += 1];
    // The same option again, for example two times --from, makes a list.
    flags[name] = ON_FLAGS.includes(name) && flags[name] !== undefined ? [flags[name], value].flat() : value;
  }
  return { flags, words };
}

// The region in System Settings says what a number without a country code means. Not readable: no region.
function macRegion() {
  try {
    return regionOf(execFileSync('/usr/bin/defaults', ['read', '-g', 'AppleLocale'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim());
  } catch { return undefined; }
}

// For development and tests: APPLE_CONNECT_TEST_PATHS names a JSON file with other database paths
// (synthetic data) and the `region`, so that the real apps and settings of the developer's Mac are never used.
function appleFromEnv() {
  const file = process.env.APPLE_CONNECT_TEST_PATHS;
  if (!file) return createApple({ region: macRegion() });
  const paths = JSON.parse(fs.readFileSync(file, 'utf8'));
  return createApple({ paths, region: paths.region, ...(paths.osascriptBin ? { osascriptBin: paths.osascriptBin } : {}) });
}

function context() {
  const store = openStore(homeDir());
  return { store, secrets: openSecrets(), apple: appleFromEnv() };
}

// For the commands that change the setup itself. They do not run beside a server.
async function ownContext() {
  const all = context();
  for (let attempt = 0; !all.store.own(); attempt += 1) {
    if (attempt === 10) throw new Error(RUNS_ALREADY);
    await new Promise((resolve) => setTimeout(resolve, 100)); // a small command may write now
  }
  return all;
}

async function ask(question, fallback = '') {
  if (!process.stdin.isTTY) return fallback;
  const reader = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { return (await reader.question(question)).trim() || fallback; } finally { reader.close(); }
}

// --- step 1: can this terminal read the apps? ---

async function showAccess(apple) {
  const check = await apple.check();
  const mark = (entry) => (entry.ok ? '✓' : entry.code === 'permission_denied' ? '✗' : '–');
  out(`  Messages ${mark(check.messages)}   Contacts ${mark(check.contacts)}   Notes ${mark(check.notes)}   Reminders ${mark(check.reminders)}`);
  const blocked = Object.values(check).some((entry) => entry.code === 'permission_denied');
  const empty = Object.entries(check).filter(([, entry]) => !entry.ok && entry.code !== 'permission_denied').map(([name]) => name);
  if (empty.length) out(dim(`  – means no data yet: open the app once (${empty.join(', ')}).`));
  return { check, blocked };
}

// Sending goes through the Messages app. macOS asks once if this terminal may control it.
// The question comes now, in setup, so that the first real message does not wait for it.
async function showSendAccess(apple) {
  const waiting = setTimeout(() => out('  macOS asks if this terminal may control Messages. Press Allow: it is needed to send.'), 1500);
  const result = await apple.checkSend().then(() => null, (error) => error);
  clearTimeout(waiting);
  out(result ? `  Sending ✗   ${result.message}` : '  Sending ✓');
}

async function accessStep(apple, flags, { title = '1/3  Access to your apps', sending = true } = {}) {
  out(bold(title));
  const { blocked } = await showAccess(apple);
  if (!blocked) { if (sending) await showSendAccess(apple); return true; }
  out(`  Turn on Full Disk Access for ${terminalName()}. I opened the Settings page.`);
  out('  Then quit this terminal app, open it again, and run this command again.');
  if (!flags.yes) execFile('/usr/bin/open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'], () => {});
  const answer = await ask('  Press Enter to stop here, or type "skip" to go on without it: ', flags.yes ? 'skip' : '');
  return answer.toLowerCase() === 'skip';
}

// --- step 2: how does the assistant reach this Mac? ---

const MODES = {
  relay: 'Cloudflare, free account: the address stays the same',
  try: 'Try now, no account: new address at each start',
  custom: 'My own address (tunnel or domain)',
  local: 'Only assistants on this Mac (Codex, Claude Code)',
};
const FIGMENT = 'Your Figment account, free: one connector for all assistants. What they read passes through Figment';

async function reachStep(store, secrets, flags) {
  out(bold('2/3  How does your assistant reach this Mac?'));
  let mode = flags.mode;
  if (mode === 'figment') return mode;
  if (!MODES[mode]) {
    Object.values(MODES).forEach((label, index) => out(`  ${index + 1}  ${label}${index === 0 ? dim('  (recommended)') : ''}`));
    out(`  5  ${FIGMENT}`);
    const picked = await ask('  Choose 1-5 [1]: ', '1');
    if (picked === '5') return 'figment';
    mode = Object.keys(MODES)[Number(picked) - 1] ?? 'relay';
  }
  store.config.mode = mode;
  store.config.publicUrl = null;
  if (mode === 'relay') {
    if (!secrets.get('relay-secret')) secrets.set('relay-secret', randomToken(32));
    out('  Cloudflare opens in your browser. Sign in or make a free account, then press Allow.');
    out('  In a new account Cloudflare also asks here for a workers.dev name: answer y and type any free name. It becomes part of your address.');
    store.config.relayName = flags.name ?? store.config.relayName ?? newRelayName();
    store.config.publicUrl = await deployRelay({ name: store.config.relayName, secret: secrets.get('relay-secret') });
    out(`  Address: ${store.config.publicUrl}`);
  }
  if (mode === 'custom') {
    const given = flags['public-url'] ?? await ask('  Your https address (it must forward to this Mac, port ' + store.config.port + '): ');
    const url = new URL(given);
    if (url.protocol !== 'https:') throw new Error('The address must start with https://');
    store.config.publicUrl = url.origin;
  }
  if (mode === 'try' && !(await which('cloudflared'))) {
    throw new Error('"Try now" needs Cloudflare\'s tunnel tool. Install it with: brew install cloudflared');
  }
  store.saveConfig();
  return mode;
}

const which = (name) => new Promise((resolve) => execFile('/usr/bin/which', [name], (error, stdout) => resolve(error ? null : stdout.trim())));

// --- step 3: the owner code ---

async function ownerStep(store) {
  out(bold('3/3  Your owner code'));
  await newCode(async (ownerCode) => { store.config.ownerCode = ownerCode; store.saveConfig(); });
}

async function newCode(save) {
  const code = newOwnerCode();
  await save(hashOwnerCode(code));
  out(`  ${bold(code)}   ${dim('You type it when you allow an assistant or a message. Shown once.')}`);
}

async function setup(flags, own) {
  own ??= await ownContext();
  const { store, secrets, apple } = own;
  out(`${bold('Apple Connect')} ${dim(`${VERSION}, by Figment. Runs on this Mac. Nothing goes to Figment, unless you choose that.`)}`);
  out();
  store.config.port ??= Number(flags.port) || DEFAULT_PORT;
  if (!(await accessStep(apple, flags))) return;
  out();
  if (await reachStep(store, secrets, flags) === 'figment') {
    const link = await pairStep(secrets, own.apple, store.config.figment, flags);
    if (!link) return;
    Object.assign(store.config, { figment: link, mode: null, publicUrl: null });
    store.saveConfig();
    out();
    await start(flags, own);
    return;
  }
  out();
  await ownerStep(store);
  out();
  await start(flags, own);
}

// --- optional: this Mac behind the Figment connector ---

const macName = () => {
  try { return execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim(); } catch { return 'Mac'; }
};

// Pairs this Mac and keeps its key in the Keychain. Returns the new pairing, or null.
async function pairStep(secrets, apple, old, flags) {
  const all = APPS.join(', ');
  const picked = typeof flags.apps === 'string' ? flags.apps : await ask(`  Which apps may be read? Enter for all (${all}): `, all);
  const apps = picked.split(/[\s,]+/).filter(Boolean).map((app) => app.toLowerCase());
  if (!apps.length || apps.some((app) => !APPS.includes(app))) throw new Error(`The apps are: ${all}`);
  let send = false;
  if (apps.includes('messages')) {
    if (flags.sending !== undefined) send = onOff(flags.sending);
    else if (!flags.yes) send = !/^n/i.test(await ask('  May it also send messages? You choose on figment.so if each one needs your approval. y/n [y]: ', process.stdin.isTTY ? 'y' : 'n'));
    if (send) await showSendAccess(apple);
  }
  out(dim(`  What your assistant asks for passes through Figment. It is never stored.${send ? ' A message that waits for your yes stays on this Mac.' : ''}`));
  const oldKey = old && secrets.get('figment-key');
  const result = await pair({
    site: siteOf(), name: macName(), apps, send, waitMs: Number(process.env.APPLE_CONNECT_PAIR_WAIT_MS) || undefined,
    show({ code, page }) {
      out(`  Your code: ${bold(code)}`);
      out(`  Confirm it here, signed in to Figment: ${page}`);
      if (!flags['no-open'] && process.stdin.isTTY) execFile('/usr/bin/open', [page], () => {});
    },
    confirm: async (account) => flags.yes || /^y(es)?$/i.test(await ask(`  Connect this Mac to the Figment account ${bold(account)}? y/n: `)),
  });
  if (result.denied) { out('  You denied this Mac on figment.so. Nothing changed.'); return null; }
  if (result.refused) { out('  Not connected. Nothing changed.'); return null; }
  try { secrets.set('figment-key', result.key); } catch (error) {
    await leave(result.link, result.key).catch(() => {});
    throw error;
  }
  if (oldKey) await leave(old, oldKey).catch(() => {}); // the pairing before this one, when it was another account
  out(`  Paired with ${result.link.account}.`);
  return result.link;
}

async function pairCommand(flags) {
  const { store, secrets, apple } = context();
  if (!(await accessStep(apple, flags, { title: 'Access to your apps', sending: false }))) return;
  out();
  out(bold('Pair this Mac with your Figment account'));
  const link = await pairStep(secrets, apple, store.config.figment, flags);
  if (!link) return;
  await makeChange(store.dir, { kind: 'figment', link });
  if (await runningServer(store.dir)) { out('  Apple Connect already runs on this Mac and is now connected.'); return; }
  out();
  if (!flags['no-start']) await start(flags);
}

const onOff = (word) => { if (!['on', 'off'].includes(word)) throw new Error('Use: on or off'); return word === 'on'; };

async function figmentSending(words) {
  const send = onOff(words[0]);
  const { store, apple } = context();
  const link = store.config.figment;
  if (!link) throw new Error('This Mac is not paired with Figment. Run: apple-connect pair');
  if (send && !link.apps.includes('messages')) throw new Error('Messages is off for Figment on this Mac. Pair it again with Messages: apple-connect pair');
  if (send) await showSendAccess(apple);
  await makeChange(store.dir, { kind: 'figment', link: { ...link, send } });
  out(send ? 'Your assistants can send through Figment when you allow it there.' : 'Nothing can be sent through Figment from this Mac.');
}

async function unpair() {
  const { store, secrets } = context();
  if (!store.config.figment) { out('This Mac is not paired with Figment.'); return; }
  const told = await tellFigment(store, secrets);
  secrets.delete('figment-key');
  await makeChange(store.dir, { kind: 'figment', link: null });
  out(told ? 'This Mac is no longer paired. Figment cannot reach it.' : `The key is gone from this Mac, so Figment cannot reach it. Figment did not answer: also press "Disconnect this Mac" on ${store.config.figment.site}/icloud/pair`);
}
// True when Figment ended the pairing, or had ended it already.
async function tellFigment(store, secrets) {
  const key = secrets.get('figment-key');
  return Boolean(key) && leave(store.config.figment, key).then(() => true, (error) => error.code === 'invalid_token');
}

function printFigment(link) {
  out();
  out(`${bold('Ready.')} This Mac is connected to Figment (${link.account}): ${link.apps.join(', ')}; sending ${link.send ? 'on' : 'off'}.`);
  out('  Add the Figment connector to your assistant and press Allow. How: https://figment.so/icloud/add');
  out(dim('  Keep this window open and the Mac on. Or start it at login: apple-connect service install'));
  out();
}

// --- start ---

// A quick tunnel prints its address once it is up.
function startQuickTunnel(port, onUrl, log) {
  const child = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'ignore', 'pipe'] });
  // cloudflared names the address first and connects a moment later. The link is shown
  // when the tunnel is connected, so the first call of the assistant does not fail.
  let seen = '';
  let url = null;
  let told = false;
  child.stderr.on('data', (chunk) => {
    if (told) return;
    seen += chunk.toString();
    url ??= /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(seen)?.[0] ?? null;
    if (url && /Registered tunnel connection/.test(seen)) { told = true; seen = ''; setTimeout(() => onUrl(url), 3000); }
  });
  child.on('exit', (code) => log(`The tunnel stopped (code ${code}). Start Apple Connect again.`));
  return child;
}

const notify = ({ title, body }) => execFile('/usr/bin/osascript', [
  '-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', '--', title, body,
], () => {});

function printLink(reach) {
  const base = reach.publicUrl ?? `http://localhost:${reach.port}`;
  out();
  out(`${bold('Ready.')} Paste this link into your assistant as a custom connector:`);
  out(`  ${bold(`${base}/mcp`)}`);
  if (reach.publicUrl) out(`  Or send your assistant this message: ${dim(`Add this MCP server and give me the sign-in link: ${base}/mcp`)}`);
  if (reach.mode === 'try') out(dim('  Trial address: it changes at the next start. For a fixed address run: apple-connect setup'));
  out(dim(`  Keep this window open. How to add it in Claude, ChatGPT, Grok and Codex: ${REPO}#connect-your-assistant`));
  out();
}

// The log of the service must not grow without end: one old part stays, at most 1 MB each.
// launchd appends to the file, so it goes on at the start after the cut.
export function capLog(file, maxBytes = 1024 * 1024) {
  if (!fs.existsSync(file) || fs.statSync(file).size <= maxBytes) return;
  fs.copyFileSync(file, `${file}.old`);
  fs.truncateSync(file);
}
const logFileOf = (store) => path.join(store.dir, 'apple-connect.log');

async function start(flags, own) {
  own ??= await ownContext();
  const { store, secrets, apple } = own;
  const server = Boolean(store.config.mode || flags.try); // false: only the Figment connector uses this Mac
  if (!server && !store.config.figment) return setup(flags, own);
  if (server && !store.config.ownerCode) await ownerStep(store);
  // How the Mac is reached in this run. --try and --port do not change the saved setup.
  const reach = {
    mode: flags.try ? 'try' : store.config.mode ?? null, publicUrl: flags.try ? null : store.config.publicUrl ?? null,
    port: Number(flags.port) || store.config.port || DEFAULT_PORT,
  };
  if (reach.mode === 'try') reach.publicUrl = null; // known when the tunnel is up
  const log = (line) => out(dim(`${new Date().toLocaleTimeString()}  ${line}`));
  let http;
  let app;
  if (server) {
    app = createApp({ reach, store, secrets, apple, icons: createIcons({ dir: path.join(store.dir, 'icons') }), notify, log });
    try { http = await startHttp({ handle: app.handle, port: reach.port, behindCloudflare: reach.mode === 'try' }); } catch (error) {
      if (error.code === 'EADDRINUSE') throw new Error(`Another program uses port ${reach.port}. Choose one: apple-connect start --port <number>`);
      throw error;
    }
  }
  // The connection to Figment, when this Mac is paired. A pairing that changes while this runs starts it again.
  let figment;
  const joinFigment = () => {
    figment?.stop();
    figment = undefined;
    reach.figment = null;
    const link = store.config.figment;
    const key = link && secrets.get('figment-key');
    if (!link) return;
    reach.figment = 'offline';
    if (!key) { reach.figment = 'unpaired'; log('The key for Figment is not in the Keychain. Run: apple-connect pair'); return; }
    let shown = false;
    figment = connectFigment({
      link, key, apple, store, log, notify,
      onState(state) {
        if (state === 'update') { log(TOO_OLD); return; }
        if (state === 'online') { if (shown) log('Connected to Figment.'); else { shown = true; printFigment(link); } }
        if (state === 'offline' && reach.figment === 'online') log('Lost the connection to Figment. Trying again.');
        if (state === 'unpaired') log('This Mac is no longer paired with Figment. Pair it again: apple-connect pair');
        if (state === 'replaced') log('Another copy of Apple Connect took this pairing. This one stopped.');
        reach.figment = state;
      },
    });
  };
  const control = await startControl({ store, reach, onChange: (change) => { if (change.kind === 'figment') joinFigment(); } });
  const events = createEvents({ store, apple, secrets, log });
  events.start();
  const tidy = () => { try { store.sweep(); capLog(logFileOf(store)); } catch (error) { log(`tidy failed: ${error.message}`); } };
  tidy();
  setInterval(tidy, MINUTE).unref();
  // The Mac must not sleep while the assistant may call. This ends when Apple Connect ends.
  const awake = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
  const children = [awake];
  let relay;
  if (store.config.figment) { if (!server) out(dim('Connecting to Figment...')); joinFigment(); }

  if (reach.mode === 'relay') {
    // The link comes when the relay answers: a new workers.dev name needs some minutes before it works.
    let connected = false;
    out(dim('Connecting to your Cloudflare relay...'));
    const slow = setTimeout(() => out('  No connection yet. A new Cloudflare address can take some minutes. Keep this window open; the link comes here.'), 5000);
    relay = startRelayClient({
      url: reach.publicUrl, secret: secrets.get('relay-secret'), handle: app.handle,
      onState: (state) => {
        if (state === 'online') {
          log('Connected to your Cloudflare relay.');
          if (!connected) { connected = true; clearTimeout(slow); printLink(reach); }
        }
        if (state === 'offline' && connected) log('Lost the relay. Trying again.');
        if (state === 'unauthorized' || state === 'replaced') clearTimeout(slow);
        if (state === 'unauthorized') log('The relay refused this Mac. Run: apple-connect setup');
        if (state === 'replaced') log('Another Mac took this relay. This one stopped.');
      },
    });
  } else if (reach.mode === 'try') {
    if (!(await which('cloudflared'))) throw new Error('"Try now" needs Cloudflare\'s tunnel tool. Install it with: brew install cloudflared');
    out(dim('Opening a trial tunnel...'));
    children.push(startQuickTunnel(http.port, (url) => { reach.publicUrl = url; printLink(reach); }, log));
  } else if (server) {
    printLink(reach);
  }

  const stop = async () => {
    relay?.stop();
    figment?.stop();
    await events.stop();
    for (const child of children) child.kill();
    await control.close();
    await http?.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// --- small commands ---

function botRows(store) {
  return Object.values(store.state.grants).sort((a, b) => a.createdAt - b.createdAt);
}

async function bots(words) {
  const store = openStore();
  const rows = botRows(store);
  if (words[0] === 'remove') {
    const grant = rows[Number(words[1]) - 1];
    if (!grant) throw new Error('Give the number of the bot: apple-connect bots');
    await makeChange(store.dir, { kind: 'remove-bot', id: grant.id });
    out(`Removed ${grant.name}.`);
    return;
  }
  if (!rows.length) { out('No assistant is connected yet.'); return; }
  rows.forEach((grant, index) => {
    const apps = ['messages', 'contacts', 'notes', 'reminders'].filter((app) => grant.scopes.includes(`${app}:read`)).join(', ');
    const sending = !grant.scopes.includes('messages:send') ? 'no sending' : grant.sendMode === 'auto' ? 'sends without asking' : 'asks before each send';
    out(`${index + 1}  ${bold(grant.name)}  ${dim(`${apps}; ${sending}`)}`);
  });
  out(dim('Remove one: apple-connect bots remove <number>.  Sending: apple-connect send-mode ask|auto [number]'));
}

async function sendMode(words) {
  const store = openStore();
  const mode = { ask: 'approve', auto: 'auto' }[words[0]];
  if (!mode) throw new Error('Use: apple-connect send-mode ask|auto [bot number]');
  const rows = botRows(store);
  const chosen = words[1] ? [rows[Number(words[1]) - 1]].filter(Boolean) : rows;
  if (!chosen.length) throw new Error('No such bot. See: apple-connect bots');
  await makeChange(store.dir, { kind: 'send-mode', ids: chosen.map((grant) => grant.id), mode });
  out(`${chosen.map((grant) => grant.name).join(', ')}: ${mode === 'auto' ? 'sends without asking' : 'asks before each send'}.`);
}

async function status() {
  const { store, apple } = context();
  const live = await runningServer(store.dir);
  const reach = live ?? { ...store.config, port: store.config.port ?? DEFAULT_PORT };
  const link = store.config.figment;
  if (!reach.mode && !link) { out('Not set up yet. Run: apple-connect'); return; }
  out(`${bold('Apple Connect')} ${VERSION}`);
  await showAccess(apple);
  if (link) {
    const state = { online: 'connected', offline: 'not connected now', unpaired: 'no longer paired. Run: apple-connect pair', replaced: 'another copy took this pairing' }[live?.figment] ?? 'not running';
    out(`  Figment: ${link.account}, ${link.apps.join(', ')}; sending ${link.send ? 'on' : 'off'}; ${state}`);
  }
  const handlers = readHandlers(store.dir).length;
  if (handlers) out(`  Event handlers: ${handlers}  ${dim('(apple-connect handlers)')}`);
  if (!reach.mode) { if (!live) out('  Start it with: apple-connect start'); return; }
  const base = reach.publicUrl ?? (reach.mode === 'try' ? null : `http://localhost:${reach.port}`);
  out(`  Link: ${base ? `${base}/mcp` : 'new at each start'}  ${dim(`(${MODES[reach.mode]})`)}`);
  out(`  Server on this Mac: ${live ? 'running' : 'not running. Start it with: apple-connect start'}`);
  if (reach.mode === 'relay') {
    const health = await fetch(`${reach.publicUrl}/__relay/health`).then((response) => response.json(), () => null);
    out(`  Cloudflare relay: ${health ? `reachable, Mac ${health.mac}` : 'not reachable'}`);
  }
  out(`  Bots: ${botRows(store).length}`);
}

const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', 'so.figment.apple-connect.self-hosted.plist');

async function service(words) {
  const store = openStore();
  const uid = process.getuid();
  if (words[0] === 'remove') {
    execFile('/bin/launchctl', ['bootout', `gui/${uid}`, PLIST], () => { fs.rmSync(PLIST, { force: true }); out('Apple Connect no longer starts at login.'); });
    return;
  }
  if (words[0] !== 'install') throw new Error('Use: apple-connect service install|remove');
  if (!store.config.mode && !store.config.figment) throw new Error('Run the setup first: apple-connect');
  if (store.config.mode === 'try') throw new Error('The trial address changes at each start. Choose a fixed one first: apple-connect setup');
  if (!store.own()) throw new Error(RUNS_ALREADY); // two copies cannot run; launchd would start the second one again and again
  store.release();
  const bin = fs.realpathSync(fileURLToPath(new URL('../bin/apple-connect.mjs', import.meta.url)));
  if (bin.includes('/_npx/')) throw new Error('Install Apple Connect first, so that its files stay in one place: npm install -g github:figment-so/apple-connect');
  const xml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const logFile = logFileOf(store);
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>so.figment.apple-connect.self-hosted</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(bin)}</string><string>start</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${xml(logFile)}</string><key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict></plist>
`);
  execFile('/bin/launchctl', ['bootstrap', `gui/${uid}`, PLIST], (error) => {
    if (error) { out(`launchd refused the service: ${error.message.trim()}`); return; }
    out('Apple Connect now starts at login and stays on.');
    out(`One more switch: give Full Disk Access to this program too (it now runs without the terminal): ${process.execPath}`);
    out('macOS also asks once if this program may control Messages. Press Allow: it is needed to send.');
    out(dim(`Log: ${logFile}`));
  });
}

async function relay(words, flags) {
  if (words[0] !== 'remove') throw new Error('Use: apple-connect relay remove');
  const { store, secrets } = await ownContext();
  const name = flags.name ?? store.config.relayName;
  if (!name) throw new Error('This Mac has no relay. Nothing to remove.');
  await removeRelay({ name, url: flags.name ? null : store.config.publicUrl });
  secrets.delete('relay-secret');
  store.config.relayName = null; // the next setup makes a new name, so a new address
  store.config.publicUrl = null;
  store.config.mode = 'local';
  store.saveConfig();
  out('The relay is gone from your Cloudflare account.');
}

async function reset() {
  const { store, secrets } = await ownContext();
  const answer = await ask(`Delete all Apple Connect settings and bots on this Mac (${store.dir})? Type yes: `);
  if (answer !== 'yes') { out('Nothing changed.'); return; }
  if (store.config.figment) await tellFigment(store, secrets);
  try { dropHandlerSecrets(store.dir, secrets); } catch { /* the file has a mistake */ }
  fs.rmSync(store.dir, { recursive: true, force: true });
  if (secrets.kind === 'keychain') for (const name of ['cookie-key', 'relay-secret', 'figment-key']) secrets.delete(name);
  out('Done. Your Cloudflare relay, if you made one, is removed with: apple-connect relay remove (before the reset), or in the Cloudflare dashboard.');
}

const HELP = `Apple Connect ${VERSION}: your assistant reads and sends iMessage from your own Mac.

  apple-connect                 set up (first time), then start
  apple-connect start           start the server  (--try: trial tunnel, no account)
  apple-connect status          what works now
  apple-connect bots            connected assistants  (bots remove <number>)
  apple-connect send-mode ask|auto [number]
  apple-connect owner-code      make a new owner code
  apple-connect on message      do something when a message comes  (--from <person> --post <url> | --run <command>)
  apple-connect handlers        what you set up with "on"  (handlers test|secret|remove <number>)
  apple-connect setup           choose again how the assistant reaches this Mac
  apple-connect service install|remove     start at login
  apple-connect pair            use this Mac with the Figment connector  (--apps messages,notes)
  apple-connect unpair          end that
  apple-connect figment-sending on|off     may assistants send through it
  apple-connect relay remove    delete the relay from your Cloudflare account
  apple-connect reset           delete everything Apple Connect stored on this Mac

${REPO}   Hosted, always on, no Mac needed: https://figment.so`;

export async function main(argv) {
  const { flags, words } = parseArgs(argv);
  const [command, ...rest] = words;
  if (flags.help || command === 'help') { out(HELP); return; }
  if (flags.version) { out(VERSION); return; }
  if (process.platform !== 'darwin' && !process.env.APPLE_CONNECT_HOME) {
    throw new Error('Apple Connect runs on a Mac. No Mac? The hosted Apple Connect needs none: https://figment.so');
  }
  switch (command) {
    case undefined: case 'start': return start(flags);
    case 'setup': return setup(flags);
    case 'status': return status();
    case 'bots': return bots(rest);
    case 'send-mode': return sendMode(rest);
    case 'owner-code': return newCode((ownerCode) => makeChange(homeDir(), { kind: 'owner-code', ownerCode }));
    case 'on': case 'handlers': {
      const { store, secrets, apple } = context();
      const parts = { dir: store.dir, secrets, apple, out, running: () => runningServer(store.dir) };
      return command === 'on' ? addHandler(parts, rest, flags) : handlerCommand(parts, rest);
    }
    case 'service': return service(rest);
    case 'relay': return relay(rest, flags);
    case 'reset': return reset();
    case 'pair': return pairCommand(flags);
    case 'unpair': return unpair();
    case 'figment-sending': return figmentSending(rest);
    default: throw new Error(`Unknown command: ${command}. See: apple-connect help`);
  }
}
