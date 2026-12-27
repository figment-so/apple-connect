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

function parseArgs(argv) {
  const flags = {};
  const words = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) { words.push(arg); continue; }
    const [name, inline] = arg.slice(2).split('=');
    if (inline !== undefined) flags[name] = inline;
    else if (argv[index + 1] !== undefined && !argv[index + 1].startsWith('--') && ['port', 'public-url', 'mode', 'name'].includes(name)) flags[name] = argv[index += 1];
    else flags[name] = true;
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

async function accessStep(apple, flags) {
  out(bold('1/3  Access to your apps'));
  const { blocked } = await showAccess(apple);
  if (!blocked) { await showSendAccess(apple); return true; }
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

async function reachStep(store, secrets, flags) {
  out(bold('2/3  How does your assistant reach this Mac?'));
  let mode = flags.mode;
  if (!MODES[mode]) {
    Object.values(MODES).forEach((label, index) => out(`  ${index + 1}  ${label}${index === 0 ? dim('  (recommended)') : ''}`));
    const picked = await ask('  Choose 1-4 [1]: ', '1');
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
  out(`${bold('Apple Connect')} ${dim(`${VERSION}, by Figment. Runs on this Mac. Nothing goes to Figment.`)}`);
  out();
  store.config.port ??= Number(flags.port) || DEFAULT_PORT;
  if (!(await accessStep(apple, flags))) return;
  out();
  await reachStep(store, secrets, flags);
  out();
  await ownerStep(store);
  out();
  await start(flags, own);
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
  if (!store.config.mode && !flags.try) return setup(flags, own);
  if (!store.config.ownerCode) await ownerStep(store);
  // How the Mac is reached in this run. --try and --port do not change the saved setup.
  const reach = {
    mode: flags.try ? 'try' : store.config.mode, publicUrl: flags.try ? null : store.config.publicUrl ?? null,
    port: Number(flags.port) || store.config.port || DEFAULT_PORT,
  };
  if (reach.mode === 'try') reach.publicUrl = null; // known when the tunnel is up
  const log = (line) => out(dim(`${new Date().toLocaleTimeString()}  ${line}`));
  const app = createApp({ reach, store, secrets, apple, icons: createIcons({ dir: path.join(store.dir, 'icons') }), notify, log });

  let http;
  try { http = await startHttp({ handle: app.handle, port: reach.port, behindCloudflare: reach.mode === 'try' }); } catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error(`Another program uses port ${reach.port}. Choose one: apple-connect start --port <number>`);
    throw error;
  }
  const control = await startControl({ store, reach });
  const tidy = () => { try { store.sweep(); capLog(logFileOf(store)); } catch (error) { log(`tidy failed: ${error.message}`); } };
  tidy();
  setInterval(tidy, MINUTE).unref();
  // The Mac must not sleep while the assistant may call. This ends when Apple Connect ends.
  const awake = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
  const children = [awake];
  let relay;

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
  } else {
    printLink(reach);
  }

  const stop = async () => {
    relay?.stop();
    for (const child of children) child.kill();
    await control.close();
    await http.close();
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
  if (!reach.mode) { out('Not set up yet. Run: apple-connect'); return; }
  out(`${bold('Apple Connect')} ${VERSION}`);
  await showAccess(apple);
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
  if (!store.config.mode) throw new Error('Run the setup first: apple-connect');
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
  fs.rmSync(store.dir, { recursive: true, force: true });
  if (secrets.kind === 'keychain') for (const name of ['cookie-key', 'relay-secret']) secrets.delete(name);
  out('Done. Your Cloudflare relay, if you made one, is removed with: apple-connect relay remove (before the reset), or in the Cloudflare dashboard.');
}

const HELP = `Apple Connect ${VERSION}: your assistant reads and sends iMessage from your own Mac.

  apple-connect                 set up (first time), then start
  apple-connect start           start the server  (--try: trial tunnel, no account)
  apple-connect status          what works now
  apple-connect bots            connected assistants  (bots remove <number>)
  apple-connect send-mode ask|auto [number]
  apple-connect owner-code      make a new owner code
  apple-connect setup           choose again how the assistant reaches this Mac
  apple-connect service install|remove     start at login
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
    case 'service': return service(rest);
    case 'relay': return relay(rest, flags);
    case 'reset': return reset();
    default: throw new Error(`Unknown command: ${command}. See: apple-connect help`);
  }
}
