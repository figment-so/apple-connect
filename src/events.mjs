// Starts the event handlers: looks for new messages, and gives each one to each handler that wants it, once.
// events.json remembers how far each handler is and what still waits: ids only, never the text of a message.
import fs from 'node:fs';
import { createFeed } from './feed.mjs';
import { eventFor, handlerProblem, handlersFile, matches, post, progressFile, readHandlers, run, secretOf } from './handlers.mjs';
import { readJson, writeJson } from './store.mjs';
import { DAY, HOUR, MINUTE } from './util.mjs';

// The same waits as hosted Apple Connect: about 9 hours in total, then the event is dropped.
export const RETRY_MS = [15_000, MINUTE, 5 * MINUTE, 30 * MINUTE, 2 * HOUR, 6 * HOUR];
const READ_AGAIN_MS = 15_000;
const MAX_WAITING = 1000; // for one handler whose receiver is gone
const KEEP_GUIDS = 2000;
// Messages can load old history again and gives it new row numbers. A message that is this much older
// than the last look is history, not news. (A phone that was off gets its messages for some days.)
const HISTORY_MS = 7 * DAY;

export function createEvents({ store, apple, secrets, clock = Date.now, log = () => {}, pollMs = 1000, runMs, postMs }) {
  const feed = createFeed({ apple, clock });
  const progress = { handlers: {}, recent: [], checkedAt: null, ...readJson(progressFile(store.dir), {}) };
  const recent = new Map(progress.recent); // guid -> row number of the messages that were handled
  const keys = new Map();
  const busy = new Set();
  const commands = new Set(); // the ones that run now: functions that end them
  let handlers = [];
  let fileStamp;
  let names = { at: 0, index: null };
  let looking = false;
  let stopped = false;
  let timer;
  let lastProblem = null;

  function save() {
    progress.recent = [...recent].slice(-KEEP_GUIDS);
    writeJson(progressFile(store.dir), progress);
  }

  // Reads handlers.json again after a change. A file with a mistake changes nothing.
  function load() {
    let stamp = null;
    try { const info = fs.statSync(handlersFile(store.dir)); stamp = `${info.mtimeMs}/${info.size}/${info.ino}`; } catch { /* no handlers yet */ }
    if (stamp === fileStamp) return;
    fileStamp = stamp;
    let list;
    try { list = readHandlers(store.dir); } catch (error) { log(`handlers.json was not read: ${error.message}`); return; }
    const seen = new Set();
    handlers = list.filter((entry, index) => {
      const problem = handlerProblem(entry) ?? (seen.has(entry.id) ? 'Its "id" is there twice.' : null);
      if (problem) log(`Handler ${index + 1} is not used. ${problem}`);
      else seen.add(entry.id);
      return !problem;
    });
    for (const id of Object.keys(progress.handlers)) if (!list.some((entry) => entry?.id === id)) delete progress.handlers[id];
    feed.again();
  }

  // A new handler starts at the time when it was made, also when Apple Connect did not run then.
  async function begin() {
    for (const { id, createdAt } of handlers) {
      if (progress.handlers[id]) continue;
      const from = createdAt ? new Date(createdAt).toISOString() : new Date(clock()).toISOString();
      progress.handlers[id] = { from, after: createdAt ? await apple.rowIdBefore(from) : await apple.lastRowId(), waiting: [], last: null };
      save();
    }
  }

  async function look() {
    if (!handlers.length || !(await feed.changed())) return;
    try {
      await begin();
      const mine = handlers.map((handler) => ({ handler, own: progress.handlers[handler.id] }));
      // Messages made a new database, or an older copy was put back: its row numbers start again lower.
      // The messages that were handled stay known, also when they come back under the same number.
      const last = await apple.lastRowId();
      if (mine.some(({ own }) => own.after > last)) for (const guid of recent.keys()) recent.set(guid, -1);
      for (const { own } of mine) if (own.after > last) own.after = 0;
      const news = progress.checkedAt === null ? 0 : progress.checkedAt - HISTORY_MS;
      const startedAt = clock();
      for (;;) {
        const after = Math.min(...mine.map(({ own }) => own.after));
        const rows = await feed.read(after);
        if (stopped || !rows.length) break;
        for (const { rowId, message } of rows) {
          const known = message !== null && recent.has(message.guid) && recent.get(message.guid) !== rowId;
          for (const { handler, own } of mine) {
            if (own.after >= rowId) continue;
            own.after = rowId;
            if (!message || known || message.date < own.from || Date.parse(message.date) < news || !matches(handler, message, apple.samePerson)) continue;
            own.waiting.push({ guid: message.guid, tries: 0, at: 0 });
            if (own.waiting.length > MAX_WAITING) { own.waiting.shift(); log(`Handler ${handler.id}: too many events wait, the oldest was dropped.`); }
          }
          if (message) { recent.delete(message.guid); recent.set(message.guid, rowId); }
        }
        while (recent.size > KEEP_GUIDS) recent.delete(recent.keys().next().value);
        save(); // before anything starts, so a crash does not lose an event
        deliver();
      }
      progress.checkedAt = startedAt;
      lastProblem = null;
    } catch (error) { feed.again(); throw error; }
  }

  async function contactNames(handle) {
    if (!handle) return undefined;
    try {
      if (!names.index || clock() - names.at > MINUTE) names = { at: clock(), index: await apple.nameIndex() };
      const name = names.index.lookupExact(handle);
      return name ? { [handle]: name } : {};
    } catch { return undefined; } // Contacts cannot be read: the event goes without names
  }

  // Each handler works alone and does one event at a time, so a slow or failing one holds up nobody else.
  function deliver() {
    for (const handler of handlers) {
      if (busy.has(handler.id)) continue;
      const own = progress.handlers[handler.id];
      const item = own?.waiting.find((entry) => entry.at <= clock());
      if (!item) continue;
      busy.add(handler.id);
      one(handler, own, item).then(() => true, (error) => {
        item.at = clock() + READ_AGAIN_MS;
        log(`Handler ${handler.id}: ${error.message}`);
      }).then((worked) => { busy.delete(handler.id); if (worked && !stopped) deliver(); });
    }
  }

  async function one(handler, own, item) {
    const message = await apple.getMessage(item.guid);
    const drop = () => { const at = own.waiting.indexOf(item); if (at >= 0) own.waiting.splice(at, 1); };
    if (!message) { drop(); save(); return; } // unsent or deleted in the meantime
    const event = eventFor(handler, message, { now: clock(), contactNames: await contactNames(message.handle) });
    if (stopped) return;
    let answer;
    if (handler.run !== undefined) {
      // Off the list before it starts: a command never runs twice for one message.
      drop();
      save();
      let end;
      answer = await run(handler, event, { timeoutMs: runMs, onStart: (stop) => { end = stop; commands.add(end); } });
      commands.delete(end);
      if (!answer.ok) log(`Handler ${handler.id}: the command failed, ${answer.result}.`);
    } else {
      if (!keys.has(handler.id)) keys.set(handler.id, secretOf(secrets, handler.id));
      answer = await post(handler.post, event, keys.get(handler.id), { now: clock(), timeoutMs: postMs });
      const wait = RETRY_MS[item.tries];
      if (answer.ok) drop();
      else if (wait === undefined) { drop(); log(`Handler ${handler.id}: ${answer.result}. The event was dropped after ${RETRY_MS.length + 1} tries.`); } else {
        if (item.tries === 0) log(`Handler ${handler.id}: ${answer.result}. Trying again.`);
        item.tries += 1;
        item.at = clock() + wait;
      }
    }
    own.last = { at: new Date(clock()).toISOString(), ok: answer.ok, result: answer.result };
    save();
  }

  // One look at the file and the database. Never throws.
  async function tick() {
    if (looking || stopped) return;
    looking = true;
    try { load(); await look(); } catch (error) {
      if (error.message !== lastProblem) log(`The event handlers cannot read Messages now: ${error.message}`);
      lastProblem = error.message;
    } finally { looking = false; }
    if (!stopped) deliver();
  }

  return {
    tick,
    start() { timer = setInterval(tick, pollMs); tick(); },
    // Ends the commands that run, and gives everything 2 seconds to finish.
    async stop() {
      stopped = true;
      clearInterval(timer);
      for (const end of commands) end('SIGTERM');
      for (const limit = Date.now() + 2000; busy.size && Date.now() < limit;) await new Promise((resolve) => setTimeout(resolve, 20));
      for (const end of commands) end('SIGKILL');
    },
    idle: () => busy.size === 0 && !looking,
  };
}
