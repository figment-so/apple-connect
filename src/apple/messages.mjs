// Reads conversations and messages from the Messages database (chat.db).
import { literal, literalList, optional } from './db.mjs';
import { decodeAttributedBody, stripPlaceholders } from './typedstream.mjs';
import {
  AppleError, appleMsToIso, exactPerson, isoToAppleMs, matcher, messageMsSql, pageArgs, pageOf, requireText, samePerson,
} from './util.mjs';

const GROUP_STYLE = 43;
const CHUNK_ROWS = 2000;
const MAX_SEARCH_ROWS = 40_000;

// 2006 and 2007 came with macOS 15: any emoji, and a sticker.
const REACTIONS = {
  2000: 'love', 2001: 'like', 2002: 'dislike', 2003: 'laugh', 2004: 'emphasize', 2005: 'question', 2006: 'emoji', 2007: 'sticker',
};
const reactionOf = (type) => REACTIONS[type] ?? (type >= 3000 && type <= 3007 ? 'removed' : undefined);

const textOf = (row) => stripPlaceholders(row.text || decodeAttributedBody(row.body && Buffer.from(row.body, 'hex')) || '');

export function createMessages(store, region) {
  // SQL for "has an attachment", by what this database offers.
  async function attachmentCountSql() {
    if ((await store.columns('message_attachment_join')).size > 0) {
      return '(SELECT COUNT(*) FROM message_attachment_join a WHERE a.message_id = m.ROWID)';
    }
    return `ifnull(${optional(await store.columns('message'), 'm')('cache_has_attachments')}, 0)`;
  }

  // A row that a person would call a message: not a group event (rename, join),
  // not unsent, and with some content.
  async function realMessageSql() {
    const col = optional(await store.columns('message'), 'm');
    return `ifnull(${col('item_type')}, 0) = 0 AND ifnull(${col('date_retracted')}, 0) = 0
      AND (ifnull(m.text, '') <> '' OR ${col('attributedBody')} IS NOT NULL OR ${await attachmentCountSql()} > 0)`;
  }

  // [ROWID, message] for these ROWIDs, in the same order. Rows whose decoded
  // text is empty and that have no attachment are left out.
  async function loadMessages(ids, chatId = null, links = false) {
    if (ids.length === 0) return [];
    const col = optional(await store.columns('message'), 'm');
    const rows = await store.all(`
      SELECT m.ROWID AS id, m.guid, m.text,
        CASE WHEN ifnull(m.text, '') = '' THEN hex(${col('attributedBody')}) END AS body,
        ${messageMsSql('m.date')} AS ms, m.is_from_me AS own, h.id AS handle,
        c.guid AS chatGuid, c.chat_identifier AS chatIdentifier, c.style, ifnull(m.service, c.service_name) AS service,
        ${await attachmentCountSql()} AS attachments, ifnull(${col('date_edited')}, 0) > 0 AS edited,
        ${col('associated_message_type')} AS reaction, ${col('associated_message_guid')} AS reactionTo,
        ${col('thread_originator_guid')} AS thread, ${col('thread_originator_part')} AS threadPart
      FROM message m
      LEFT JOIN handle h ON h.ROWID = m.handle_id
      LEFT JOIN (SELECT message_id, MIN(chat_id) AS chat_id FROM chat_message_join
        WHERE message_id IN ${literalList(ids)} GROUP BY message_id) j ON j.message_id = m.ROWID
      LEFT JOIN chat c ON c.ROWID = ${chatId === null ? 'j.chat_id' : literal(chatId)}
      WHERE m.ROWID IN ${literalList(ids)}`);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      if (!row) return [];
      const text = textOf(row);
      if (text === '' && row.attachments === 0) return [];
      const reaction = reactionOf(row.reaction);
      return [[id, {
        guid: row.guid,
        text,
        date: appleMsToIso(row.ms),
        isFromMe: row.own === 1,
        handle: row.own === 1 ? null : row.handle,
        chatGuid: row.chatGuid,
        chatIdentifier: row.chatIdentifier,
        isGroup: row.style === GROUP_STYLE,
        service: row.service,
        ...(row.attachments > 0 && { attachments: row.attachments }),
        ...(row.edited === 1 && { edited: true }),
        ...(reaction && { reaction }),
        // Which message a reaction or a reply in a thread belongs to.
        ...(links && row.reactionTo && { associatedMessageGuid: row.reactionTo, associatedMessageType: row.reaction }),
        ...(links && row.thread && { threadOriginatorGuid: row.thread, threadOriginatorPart: row.threadPart }),
      }]];
    });
  }

  // Goes through matching rows, newest first, until `need` messages pass
  // `test`. The text is often only in a blob, so SQL cannot filter on it. SQL
  // gives the ordered ROWIDs; contents follow in chunks.
  async function scan({ where, chatId, need, test = () => true, firstRows, maxRows = Infinity, links }) {
    const found = [];
    const seen = new Set();
    for (let want = Math.min(firstRows, maxRows); ; want = Math.min(want * 4, maxRows)) {
      // One more than `want` shows if older rows are left.
      const rows = await store.all(`SELECT m.ROWID AS id FROM message m WHERE ${where}
        ORDER BY ${messageMsSql('m.date')} DESC, m.ROWID DESC LIMIT ${literal(want + 1)}`);
      const more = rows.length > want;
      const ids = rows.slice(0, want).map((row) => row.id).filter((id) => !seen.has(id));
      for (let at = 0; at < ids.length; at += CHUNK_ROWS) {
        const chunk = ids.slice(at, at + CHUNK_ROWS);
        chunk.forEach((id) => seen.add(id));
        for (const [, message] of await loadMessages(chunk, chatId, links)) if (test(message)) found.push(message);
        if (found.length >= need) return { found, scanned: seen.size, complete: true };
      }
      if (!more) return { found, scanned: seen.size, complete: true };
      if (want >= maxRows) {
        const [last] = await store.all(`SELECT ${messageMsSql('m.date')} AS ms, m.ROWID AS id FROM message m WHERE m.ROWID = ${literal(rows[want - 1].id)}`);
        return { found, scanned: seen.size, complete: false, last };
      }
    }
  }

  async function handleIds(handles) {
    const wanted = handles.map((handle) => requireText(handle, 'handle'));
    const rows = await store.all('SELECT ROWID AS id, id AS handle FROM handle');
    return rows.filter((row) => wanted.some((handle) => samePerson(handle, row.handle, region))).map((row) => row.id);
  }

  async function filters({ chatGuid, since, until, handle, isFromMe }) {
    const where = [await realMessageSql()];
    let chatId = null;
    if (since !== undefined) where.push(`${messageMsSql('m.date')} >= ${literal(isoToAppleMs(since, 'since'))}`);
    if (until !== undefined) where.push(`${messageMsSql('m.date')} < ${literal(isoToAppleMs(until, 'until'))}`);
    if (isFromMe !== undefined) where.push(`m.is_from_me = ${isFromMe ? 1 : 0}`);
    if (chatGuid !== undefined) {
      const rows = await store.all(`SELECT ROWID AS id FROM chat WHERE guid = ${literal(chatGuid)}`);
      if (rows.length === 0) throw new AppleError('not_found', 'There is no conversation with this id on this Mac.');
      chatId = rows[0].id;
      where.push(`m.ROWID IN (SELECT message_id FROM chat_message_join WHERE chat_id = ${literal(chatId)})`);
    }
    if (handle !== undefined) {
      // Messages from this person anywhere, and own messages in the one-to-one
      // chat with this person. Own group messages have no single other party.
      const ids = literalList(await handleIds([handle]));
      where.push(`((m.is_from_me = 0 AND m.handle_id IN ${ids}) OR (m.is_from_me = 1 AND m.ROWID IN (
        SELECT j.message_id FROM chat_message_join j JOIN chat c ON c.ROWID = j.chat_id
        JOIN chat_handle_join ch ON ch.chat_id = c.ROWID
        WHERE c.style <> ${GROUP_STYLE} AND ch.handle_id IN ${ids})))`);
    }
    return { where: where.join(' AND '), chatId };
  }

  // `skip`: messages that must not show or count. `links`: with the ids of reactions and threads.
  async function listMessages(args = {}) {
    const page = pageArgs(args);
    const need = page.offset + page.limit + 1;
    const { found } = await scan({ ...(await filters(args)), need, firstRows: need + 50, links: args.links, ...(args.skip && { test: (message) => !args.skip(message) }) });
    return pageOf(found.slice(page.offset), page);
  }

  // One call reads at most MAX_SEARCH_ROWS rows. If older rows are left, `older`
  // has the arguments that continue there: `start` (the last row that was read) and `offset`.
  async function searchMessages(args = {}) {
    const page = pageArgs(args);
    const contains = matcher(requireText(args.query, 'query'));
    const { where, chatId } = await filters(args);
    const date = messageMsSql('m.date');
    const after = args.start && `(${date} < ${literal(args.start.ms)} OR (${date} = ${literal(args.start.ms)} AND m.ROWID < ${literal(args.start.id)}))`;
    const { found, scanned, complete, last } = await scan({
      where: after ? `${where} AND ${after}` : where,
      chatId,
      need: page.offset + page.limit + 1,
      test: (message) => contains(message.text) && !args.skip?.(message),
      links: args.links,
      firstRows: MAX_SEARCH_ROWS,
      maxRows: MAX_SEARCH_ROWS,
    });
    return pageOf(found.slice(page.offset), page, {
      scanned, complete, ...(last && { older: { start: last, offset: Math.max(0, page.offset - found.length) } }),
    });
  }

  // The newest real message of each chat.
  async function lastMessages(chatIds) {
    const byDate = (await store.columns('chat_message_join')).has('message_date') ? 'j.message_date' : 'm.date';
    const real = await realMessageSql();
    const last = new Map();
    if (chatIds.length === 0) return last;
    // A few candidates per chat: the newest can turn out empty once decoded.
    const candidates = await store.all(chatIds.map((id) => `SELECT * FROM (
      SELECT j.chat_id AS chatId, m.ROWID AS id FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id
      WHERE j.chat_id = ${literal(id)} AND ${real} ORDER BY ${byDate} DESC, m.ROWID DESC LIMIT 5)`).join(' UNION ALL '));
    const chatOf = new Map(candidates.map((row) => [row.id, row.chatId]));
    for (const [id, message] of await loadMessages([...chatOf.keys()])) {
      const chatId = chatOf.get(id);
      if (!last.has(chatId)) last.set(chatId, { text: message.text, date: message.date, isFromMe: message.isFromMe });
    }
    return last;
  }

  // Conversation rows, newest activity first. `where` can use c.*.
  async function conversations({ where, limit = -1, offset = 0 }) {
    const activity = (await store.columns('chat_message_join')).has('message_date')
      ? '(SELECT MAX(j.message_date) FROM chat_message_join j WHERE j.chat_id = c.ROWID)'
      : '(SELECT MAX(m.date) FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID)';
    const chats = await store.all(`
      SELECT id, guid, style, chatIdentifier, service, displayName, ${messageMsSql('activity')} AS ms FROM (
        SELECT c.ROWID AS id, c.guid, c.style, c.chat_identifier AS chatIdentifier, c.service_name AS service,
          c.display_name AS displayName, ${activity} AS activity
        FROM chat c WHERE ${where})
      ORDER BY ms DESC, id DESC LIMIT ${literal(limit)} OFFSET ${literal(offset)}`);
    const ids = chats.map((chat) => chat.id);
    const people = await store.all(`SELECT DISTINCT ch.chat_id AS chatId, h.id AS handle
      FROM chat_handle_join ch JOIN handle h ON h.ROWID = ch.handle_id WHERE ch.chat_id IN ${literalList(ids)} ORDER BY h.ROWID`);
    // In parts: SQLite joins at most 500 SELECTs in one statement.
    const last = new Map();
    for (let at = 0; at < ids.length; at += 100) for (const [id, message] of await lastMessages(ids.slice(at, at + 100))) last.set(id, message);
    return chats.map((chat) => ({
      guid: chat.guid,
      displayName: chat.displayName || null,
      chatIdentifier: chat.chatIdentifier,
      isGroup: chat.style === GROUP_STYLE,
      service: chat.service,
      participants: people.filter((row) => row.chatId === chat.id).map((row) => row.handle),
      lastMessage: last.get(chat.id) ?? null,
      lastActivityAt: appleMsToIso(chat.ms),
    }));
  }

  async function listConversations(args = {}) {
    const page = pageArgs(args);
    // Messages keeps empty chat rows (for example after a delete). Leave them out.
    const where = 'EXISTS (SELECT 1 FROM chat_message_join j WHERE j.chat_id = c.ROWID)';
    const [{ total }] = await store.all(`SELECT COUNT(*) AS total FROM chat c WHERE ${where}`);
    const rows = await conversations({ where, limit: page.limit + 1, offset: page.offset });
    return pageOf(rows, page, { total });
  }

  async function getChat(chatGuid) {
    return (await conversations({ where: `c.guid = ${literal(chatGuid)}` }))[0] ?? null;
  }

  async function chatsForHandles(handles) {
    const ids = await handleIds(handles);
    const rows = await conversations({
      where: `c.ROWID IN (SELECT chat_id FROM chat_handle_join WHERE handle_id IN ${literalList(ids)})`,
    });
    return [...rows.filter((row) => !row.isGroup), ...rows.filter((row) => row.isGroup)];
  }

  // The one-to-one conversations with exactly this person, iMessage first. The full number or the
  // address must be equal: +15550100001 is not +445550100001.
  async function chatsWithExactly(person) {
    const same = (value) => typeof value === 'string' && exactPerson(value, region) === exactPerson(person, region);
    const rank = (row) => ['iMessage', 'RCS', 'SMS'].indexOf(row.service);
    return (await chatsForHandles([person]))
      .filter((row) => !row.isGroup && row.participants.length <= 1 && same(row.chatIdentifier) && row.participants.every(same)
        && same(row.guid.split(';').at(-1)) && rank(row) >= 0)
      .sort((a, b) => rank(a) - rank(b));
  }

  async function maxRowId() {
    return (await store.all('SELECT ifnull(MAX(ROWID), 0) AS id FROM message'))[0].id;
  }

  // The highest ROWID that was ever given. It stays when the newest message is deleted.
  async function lastRowId() {
    const known = (await store.columns('sqlite_sequence')).size > 0;
    const [{ id }] = await store.all(`SELECT max(ifnull((SELECT MAX(ROWID) FROM message), 0),
      ${known ? "ifnull((SELECT seq FROM sqlite_sequence WHERE name = 'message'), 0)" : '0'}) AS id`);
    return id;
  }

  // The place in the table just before the first message with this date or a later one.
  async function rowIdBefore(iso) {
    const [{ id }] = await store.all(`SELECT MIN(m.ROWID) AS id FROM message m WHERE ${messageMsSql('m.date')} >= ${literal(isoToAppleMs(iso, 'since'))}`);
    return id === null ? lastRowId() : id - 1;
  }

  // What was added after a ROWID, in the order in which it came. `message` is null for a row that is not a message.
  // `ready` is false while Messages still writes the row: it has no conversation or no content yet.
  async function rowsAfter(rowId, limit = 500) {
    const col = optional(await store.columns('message'), 'm');
    const rows = await store.all(`SELECT m.ROWID AS id, ${await realMessageSql()} AS real,
        ifnull(${col('item_type')}, 0) <> 0 OR ifnull(${col('date_retracted')}, 0) <> 0 AS other,
        EXISTS (SELECT 1 FROM chat_message_join j WHERE j.message_id = m.ROWID) AS placed
      FROM message m WHERE m.ROWID > ${literal(rowId)} ORDER BY m.ROWID LIMIT ${literal(limit)}`);
    const found = new Map(await loadMessages(rows.filter((row) => row.real === 1).map((row) => row.id), null, true));
    return rows.map((row) => ({ rowId: row.id, message: found.get(row.id) ?? null, ready: row.other === 1 || (row.placed === 1 && found.has(row.id)) }));
  }

  async function getMessage(guid) {
    const rows = await store.all(`SELECT m.ROWID AS id FROM message m WHERE m.guid = ${literal(guid)} AND ${await realMessageSql()}`);
    return (await loadMessages(rows.map((row) => row.id), null, true))[0]?.[1] ?? null;
  }

  // SQL and decoder for the delivery state of one message.
  async function statusSql() {
    const col = optional(await store.columns('message'), 'm');
    return `ifnull(${col('error')}, 0) AS error, ifnull(${col('is_sent')}, 0) AS sent, ifnull(${col('is_delivered')}, 0) AS delivered,
      ${messageMsSql(`nullif(${col('date_delivered')}, 0)`)} AS deliveredMs, ${messageMsSql(`nullif(${col('date_read')}, 0)`)} AS readMs`;
  }
  function stateOf(row) {
    if (row.error !== 0) return 'failed';
    if (row.readMs !== null) return 'read';
    if (row.delivered === 1) return 'delivered';
    return row.sent === 1 ? 'submitted' : 'pending';
  }

  async function findSent({ afterRowId, text, chatGuid, to }) {
    const col = optional(await store.columns('message'), 'm');
    const rows = await store.all(`
      SELECT m.ROWID AS id, m.guid, m.text, CASE WHEN ifnull(m.text, '') = '' THEN hex(${col('attributedBody')}) END AS body,
        ${messageMsSql('m.date')} AS ms, h.id AS handle, c.guid AS chatGuid, c.chat_identifier AS chatIdentifier, ${await statusSql()}
      FROM message m
      LEFT JOIN handle h ON h.ROWID = m.handle_id
      LEFT JOIN chat_message_join j ON j.message_id = m.ROWID
      LEFT JOIN chat c ON c.ROWID = j.chat_id
      WHERE m.is_from_me = 1 AND m.ROWID > ${literal(afterRowId)} AND ifnull(${col('item_type')}, 0) = 0
      ORDER BY m.ROWID DESC LIMIT 1000`);
    const wantedText = stripPlaceholders(text);
    const inRightChat = (row) => (chatGuid !== undefined
      ? row.chatGuid === chatGuid
      : [row.chatIdentifier, row.handle].some((handle) => handle && exactPerson(handle, region) === exactPerson(to, region)));
    const row = rows.find((candidate) => inRightChat(candidate) && textOf(candidate) === wantedText);
    return row ? { guid: row.guid, rowId: row.id, chatGuid: row.chatGuid, date: appleMsToIso(row.ms), state: stateOf(row) } : null;
  }

  async function getStatus(guid) {
    const [row] = await store.all(`SELECT ${await statusSql()} FROM message m WHERE m.guid = ${literal(guid)}`);
    if (!row) return null;
    return {
      state: stateOf(row),
      ...(row.error !== 0 && { error: row.error }),
      ...(row.deliveredMs !== null && { dateDelivered: appleMsToIso(row.deliveredMs) }),
      ...(row.readMs !== null && { dateRead: appleMsToIso(row.readMs) }),
    };
  }

  const probe = () => store.all('SELECT ROWID FROM message LIMIT 1');

  return {
    listConversations, listMessages, searchMessages, chatsForHandles, chatsWithExactly, getChat, maxRowId, findSent, getStatus, probe,
    lastRowId, rowIdBefore, rowsAfter, getMessage, messagesStamp: store.stamp,
  };
}
