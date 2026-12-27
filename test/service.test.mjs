// "service install": refused when it cannot work, and its log stays small.
// HOME is a temp folder and launchctl is a stand-in, so nothing is installed on this Mac.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { newDir } from './helpers.mjs';

const home = newDir();
process.env.HOME = home;
process.env.APPLE_CONNECT_HOME = join(home, 'data');
process.env.APPLE_CONNECT_SECRETS_FILE = join(home, 'secrets.json');
process.env.APPLE_CONNECT_TEST_PATHS = join(home, 'paths.json');
writeFileSync(join(home, 'paths.json'), JSON.stringify({ messagesDb: join(home, 'none.db'), addressBookDir: home, notesDb: join(home, 'none.db'), remindersDir: home, osascriptBin: '/usr/bin/false' }));

const commands = [];
const realExecFile = childProcess.execFile;
childProcess.execFile = (bin, args, done) => { commands.push([bin, ...args]); done?.(null, '', ''); };
syncBuiltinESMExports();
after(() => { childProcess.execFile = realExecFile; syncBuiltinESMExports(); });

const cli = await import('../src/cli.mjs');
const { openStore } = await import('../src/store.mjs');
const plist = join(home, 'Library', 'LaunchAgents', 'so.figment.apple-connect.self-hosted.plist');
const setUp = (mode) => { const store = openStore(); store.config = { mode, publicUrl: null, port: 47600 }; store.saveConfig(); return store; };

test('the trial mode cannot start at login', async () => {
  setUp('try').release?.();
  await assert.rejects(async () => cli.main(['service', 'install']), /trial address/);
  assert.equal(existsSync(plist), false);
  assert.deepEqual(commands, []);
});

test('no service while a copy runs; after that it installs', async () => {
  const running = setUp('local');
  await assert.rejects(async () => cli.main(['service', 'install']), /already runs/);
  assert.equal(existsSync(plist), false);
  running.release();
  await cli.main(['service', 'install']);
  assert.equal(existsSync(plist), true);
  assert.deepEqual(commands.map(([bin, verb]) => [bin, verb]), [['/bin/launchctl', 'bootstrap']]);
});

test('a big log is cut; one old part stays', () => {
  const file = join(home, 'apple-connect.log');
  writeFileSync(file, 'x'.repeat(500));
  cli.capLog(file, 1000);
  assert.equal(statSync(file).size, 500);
  writeFileSync(file, 'y'.repeat(1500));
  cli.capLog(file, 1000);
  assert.equal(statSync(file).size, 0);
  assert.equal(readFileSync(`${file}.old`, 'utf8').length, 1500);
});
