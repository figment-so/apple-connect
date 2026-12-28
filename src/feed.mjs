// New rows of the Messages database, in the order in which they came.
// The event handlers and the tool that waits for a message both read them here.
const SETTLE_MS = 5000;
const FULL_LOOK_MS = 60_000;

export function createFeed({ apple, clock = Date.now }) {
  let stamp = null;
  let lookedAt = 0;
  let unfinished = null; // a row that Messages still writes: { rowId, since }

  // The rows after `rowId`. A row that is not complete stops the list for up to 5 seconds, so nothing is passed over.
  async function read(rowId, limit) {
    const rows = await apple.rowsAfter(rowId, limit);
    const stop = rows.findIndex((row) => !row.ready);
    if (stop === -1) { unfinished = null; return rows; }
    if (unfinished?.rowId !== rows[stop].rowId) unfinished = { rowId: rows[stop].rowId, since: clock() };
    if (clock() - unfinished.since < SETTLE_MS) return rows.slice(0, stop);
    unfinished = null;
    return rows.slice(0, stop + 1);
  }

  // False when nothing can be new since the last look. Once a minute it says true, to be sure.
  async function changed() {
    const now = await apple.messagesStamp();
    if (now === stamp && !unfinished && clock() - lookedAt < FULL_LOOK_MS) return false;
    stamp = now;
    lookedAt = clock();
    return true;
  }

  return { read, changed, again() { stamp = null; } };
}
