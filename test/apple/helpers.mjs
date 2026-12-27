import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApple } from '../../src/apple/index.mjs';
import { buildFixtures } from '../fixtures/build.mjs';

// A fresh set of databases, removed when the test file ends. The space and "%"
// in the folder name prove that paths are encoded correctly.
export function setup(after, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'apple connect 100%-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = buildFixtures(dir, options);
  return { dir, paths, apple: createApple({ paths, region: 'region' in options ? options.region : 'US', osascriptBin: paths.osascriptBin, sendTimeoutMs: options.sendTimeoutMs }) };
}

export const code = (expected) => (error) => error.name === 'AppleError' && error.code === expected && error.message.length > 10;
