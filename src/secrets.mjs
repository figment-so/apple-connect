// The few secrets that must be readable again (relay key, cookie key) live in the macOS Keychain.
// Tests, and people who prefer it, can use a file instead: APPLE_CONNECT_SECRETS_FILE.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SERVICE = 'so.figment.apple-connect.self-hosted';
const NAME = /^[a-z][a-z0-9-]{0,40}$/;
const VALUE = /^[A-Za-z0-9_.~-]{1,200}$/;

function fileSecrets(file) {
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const write = (all) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(all), { mode: 0o600 });
  };
  return {
    kind: 'file',
    get: (name) => read()[name] ?? null,
    set: (name, value) => write({ ...read(), [name]: value }),
    delete: (name) => { const all = read(); delete all[name]; write(all); },
  };
}

function keychainSecrets(securityBin = '/usr/bin/security') {
  return {
    kind: 'keychain',
    get(name) {
      const result = spawnSync(securityBin, ['find-generic-password', '-s', SERVICE, '-a', name, '-w'], { encoding: 'utf8' });
      return result.status === 0 ? result.stdout.trim() : null;
    },
    set(name, value) {
      // The value goes in on stdin, so it never shows in the process list.
      const result = spawnSync(securityBin, ['-i'], {
        input: `add-generic-password -U -s ${SERVICE} -a ${name} -w ${value}\n`, encoding: 'utf8',
      });
      if (result.status !== 0) throw new Error(`The Keychain refused to save a secret: ${result.stderr.trim()}`);
    },
    delete(name) {
      spawnSync(securityBin, ['delete-generic-password', '-s', SERVICE, '-a', name], { encoding: 'utf8' });
    },
  };
}

export function openSecrets(env = process.env) {
  const backend = env.APPLE_CONNECT_SECRETS_FILE ? fileSecrets(env.APPLE_CONNECT_SECRETS_FILE) : keychainSecrets();
  const check = (name, value) => {
    if (!NAME.test(name)) throw new Error(`Bad secret name: ${name}`);
    if (value !== undefined && !VALUE.test(value)) throw new Error('A secret may hold only letters, digits and _ . ~ -');
  };
  return {
    kind: backend.kind,
    get(name) { check(name); return backend.get(name); },
    set(name, value) { check(name, value); backend.set(name, value); },
    delete(name) { check(name); backend.delete(name); },
  };
}
