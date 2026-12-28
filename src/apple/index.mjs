// Everything this Mac can tell about Messages, Contacts, Notes and Reminders.
// Reading never writes; only sendText changes anything, through the Messages app.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createContacts } from './contacts.mjs';
import { openStore } from './db.mjs';
import { createMessages } from './messages.mjs';
import { createNotes } from './notes.mjs';
import { createReminders } from './reminders.mjs';
import { createSendCheck, createSender, normalizeRecipient } from './send.mjs';
import { AppleError, fullNumber, samePerson } from './util.mjs';

export { AppleError, normalizeRecipient };

// region: ISO country code of this Mac, for example "US". It says what a number without a country code means.
export function createApple({
  home = homedir(), sqliteBin = '/usr/bin/sqlite3', osascriptBin = '/usr/bin/osascript', paths = {}, region, sendTimeoutMs,
} = {}) {
  const library = join(home, 'Library');
  const {
    messagesDb = join(library, 'Messages/chat.db'),
    addressBookDir = join(library, 'Application Support/AddressBook'),
    notesDb = join(library, 'Group Containers/group.com.apple.notes/NoteStore.sqlite'),
    remindersDir = join(library, 'Group Containers/group.com.apple.reminders/Container_v1/Stores'),
  } = paths;

  const { probe: probeMessages, ...messages } = createMessages(openStore(
    sqliteBin, messagesDb, 'Messages has no history on this Mac yet. Open the Messages app once and sign in.'), region);
  const { probe: probeContacts, ...contacts } = createContacts({ sqliteBin, dir: addressBookDir, region });
  const { probe: probeNotes, ...notes } = createNotes(openStore(
    sqliteBin, notesDb, 'Notes has no data on this Mac yet. Open the Notes app once.'));
  const { probe: probeReminders, ...reminders } = createReminders({ sqliteBin, dir: remindersDir });

  // Says for each app if it can be read, and if not, what to do. Never throws.
  async function check() {
    const probes = { messages: probeMessages, contacts: probeContacts, notes: probeNotes, reminders: probeReminders };
    const results = await Promise.all(Object.entries(probes).map(([name, probe]) => probe().then(
      () => [name, { ok: true }],
      (error) => [name, { ok: false, code: error.code ?? 'unavailable', message: error.message }],
    )));
    return Object.fromEntries(results);
  }

  const sendText = createSender({ osascriptBin, region, timeoutMs: sendTimeoutMs });

  const checkSend = createSendCheck({ osascriptBin });

  return {
    ...messages, ...contacts, ...notes, ...reminders, sendText, check, checkSend,
    normalizeRecipient: (to) => normalizeRecipient(to, region), fullNumber: (value) => fullNumber(value, region),
    samePerson: (a, b) => samePerson(a, b, region),
  };
}
