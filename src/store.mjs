// One folder on the Mac holds everything Apple Connect remembers.
// config.json: how this Mac is set up. state.json: bots, tokens (as hashes only) and sends.
// Only one process may write them: the one that holds the lock.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DAY = 24 * 3600_000;
export const RUNS_ALREADY = 'Apple Connect already runs on this Mac. Close its window, or run: apple-connect service remove';

export function homeDir(env = process.env) {
  return env.APPLE_CONNECT_HOME || path.join(os.homedir(), 'Library', 'Application Support', 'Apple Connect');
}

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`Cannot read ${file}: ${error.message}`);
  }
}

// Writes to a temp file first, so a crash never leaves half a file. Only this user may read it.
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 1), { mode: 0o600 });
  fs.renameSync(temp, file);
}

// macOS locks a file while it is open (O_EXLOCK). The lock ends with the process, also after a crash,
// so there is never an old lock to clean up. Node has no name for this flag.
const O_EXLOCK = 0x20;
function lockFile(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { O_RDWR, O_CREAT, O_NONBLOCK } = fs.constants;
  try { return fs.openSync(path.join(dir, 'lock'), O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK, 0o600); } catch (error) {
    if (error.code === 'EAGAIN') return null;
    throw error;
  }
}

const EMPTY_STATE = () => ({ clients: {}, grants: {}, tokens: {}, codes: {}, approvals: {}, sends: {}, accessRequests: {} });

export function openStore(dir = homeDir(), clock = Date.now) {
  const configFile = path.join(dir, 'config.json');
  const stateFile = path.join(dir, 'state.json');
  let lock = null;
  const read = () => {
    store.config = readJson(configFile, {});
    store.state = { ...EMPTY_STATE(), ...readJson(stateFile, {}) };
    delete store.state.requests; // an early version kept open sign-in pages here
  };
  const mustOwn = () => {
    lock ??= lockFile(dir);
    if (lock === null) throw new Error(RUNS_ALREADY);
  };
  const store = {
    dir,
    // Makes this process the only writer, until release() or its end. False: another process is.
    own() {
      if (lock !== null) return true;
      lock = lockFile(dir);
      if (lock === null) return false;
      read(); // the last owner may have changed the files since we read them
      return true;
    },
    release() { if (lock !== null) fs.closeSync(lock); lock = null; },
    saveConfig() { mustOwn(); writeJson(configFile, store.config); },
    save() { mustOwn(); prune(store.state, clock()); writeJson(stateFile, store.state); },
    // Drops what has ended, also when nothing else happens.
    sweep() { if (prune(store.state, clock())) store.save(); },
  };
  read();
  return store;
}

// Drops what has ended: old codes, tokens and approvals, and message text that is not needed any more.
function prune(state, now) {
  let changed = false;
  // A message that the owner did not approve in time: its text goes at once.
  for (const row of Object.values(state.sends)) {
    if (row.state === 'approval_required' && (state.approvals[row.approvalId]?.expiresAt ?? 0) < now) {
      row.state = 'expired';
      forgetMessage(row);
      changed = true;
    } else if (row.text !== undefined && row.createdAt + DAY < now) { forgetMessage(row); changed = true; }
  }
  for (const table of ['tokens', 'codes', 'approvals', 'accessRequests']) {
    for (const [key, row] of Object.entries(state[table])) {
      if (row.expiresAt && row.expiresAt + DAY < now) { delete state[table][key]; changed = true; }
    }
  }
  // A send record stays 30 days so that a repeated key never sends twice.
  for (const [key, row] of Object.entries(state.sends)) {
    if (row.createdAt + 30 * DAY < now) { delete state.sends[key]; changed = true; }
  }
  return changed;
}

// A finished send keeps its state, but not what was written and the names of the people.
export function forgetMessage(record) {
  delete record.text;
  delete record.recipient;
}
