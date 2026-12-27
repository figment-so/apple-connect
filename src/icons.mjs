// The app icons on the Allow page come from the apps on this Mac (Messages, Contacts, Notes, Reminders).
// Nothing of Apple's is shipped in this project: the Mac's own tools copy the picture at first use.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const APPS = { messages: 'Messages', contacts: 'Contacts', notes: 'Notes', reminders: 'Reminders' };
const run = (bin, args) => new Promise((resolve) => execFile(bin, args, { timeout: 10_000 }, (error, stdout) => resolve(error ? null : stdout.trim())));

export function createIcons({ dir, appsDir = '/System/Applications' }) {
  const made = new Map();
  async function make(key) {
    const contents = path.join(appsDir, `${APPS[key]}.app`, 'Contents');
    const name = await run('/usr/bin/plutil', ['-extract', 'CFBundleIconFile', 'raw', path.join(contents, 'Info.plist')]);
    if (!name) return null;
    const source = path.join(contents, 'Resources', name.endsWith('.icns') ? name : `${name}.icns`);
    const target = path.join(dir, `${key}.png`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const done = await run('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '128', source, '--out', target]);
    return done === null ? null : target;
  }
  return {
    // Returns the PNG bytes, or null (the page then shows the row without a picture).
    async get(key) {
      if (!APPS[key]) return null;
      const file = path.join(dir, `${key}.png`);
      if (!made.has(key)) made.set(key, fs.existsSync(file) ? file : await make(key));
      try { return made.get(key) ? fs.readFileSync(made.get(key)) : null; } catch { return null; }
    },
  };
}
