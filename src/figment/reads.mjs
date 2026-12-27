// Optional: the reads that figment.so may ask from this Mac, when its owner paired it (link.mjs).
// It maps each named read to the same read-only readers that the self-hosted server uses. Nothing here
// can send, change or delete anything, and there is no general "run this" operation. Sending is in sends.mjs.
import { AppleError } from '../apple/index.mjs';

export const APPS = ['messages', 'contacts', 'notes', 'reminders'];
const MAX_ANSWER = 900 * 1024; // the relay takes 1 MB
const SEARCH_ROUNDS = 5;
const SEARCH_MS = 15_000;

const iso = (ms) => (ms === undefined ? undefined : new Date(ms).toISOString());
const isoEnd = (ms) => (ms === undefined ? undefined : new Date(ms + 1).toISOString()); // the readers stop before `until`
const drop = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const page = ({ limit, offset }) => drop({ limit, offset });

// --- Figment's own sign-in codes ---
// Such a code in a text message would let an assistant sign in to Figment as you. Figment names the senders;
// this Mac leaves those messages out before it searches and counts.
const CODE_TEXTS = [
  /^\s*\d{4,8}\s+is\s+your\s+Figment\s+code\b/i,
  /^\s*\d{4,8}\s+is\s+your\s+code\s+to\s+log\s+out\s+of\s+Apple\b/i,
  /^\s*Your\s+Figment\s+code(?:\s+is)?:?\s+\d{4,8}\b/i,
];
const SENDER = /^(?:[^\s@]{1,128}@[^\s@]{1,190}|\d{3,15}|id:[a-z0-9]{1,16})$/;

function normalSender(value) {
  const text = String(value ?? '').trim();
  if (text.includes('@')) return text.toLowerCase();
  if (/^[+()\d\s.-]{3,40}$/.test(text)) {
    const digits = text.replace(/\D/g, '');
    return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  }
  return /[A-Za-z]/.test(text) ? `id:${text.replace(/[\s._-]/g, '').toLowerCase()}` : null;
}

function codeFilter(value) {
  if (value === undefined) return undefined;
  const { senders, anySender = false } = value ?? {};
  if (!Array.isArray(senders) || senders.length > 20 || typeof anySender !== 'boolean' || !senders.every((item) => typeof item === 'string' && SENDER.test(item))) {
    throw Object.assign(new Error('Unknown sender filter.'), { code: 'figment_codes_invalid' });
  }
  const any = anySender || senders.length === 0;
  return (message) => !message.isFromMe && !message.isGroup && CODE_TEXTS.some((text) => text.test(message.text))
    && (any || senders.includes(normalSender(message.handle)));
}

// --- rows in the form of figment.so ---

const chatRow = (chat) => ({ ...chat, style: chat.isGroup ? 43 : 45 });
const messageRow = ({ attachments, reaction, ...message }) => ({ ...message, ...(attachments ? { attachments: Array.from({ length: attachments }, () => ({})) } : {}) });
const contactRow = (contact) => ({
  ...contact,
  phones: contact.phones.map((item) => item.value), emails: contact.emails.map((item) => item.value),
  ...(contact.firstName === undefined ? {} : { phoneNumbers: contact.phones, emailAddresses: contact.emails }),
});
const listOf = (result, row = (item) => item) => ({
  items: result.data.map(row), offset: result.offset, nextOffset: result.nextOffset, hasMore: result.hasMore,
  ...(result.total === undefined ? {} : { total: result.total }),
  ...(result.lockedSkipped === undefined ? {} : { lockedSkipped: result.lockedSkipped }),
});

// Fewer rows when the page is too large for one answer. The next page starts after the last row that is here.
function fit(answer) {
  let result = answer;
  while (Buffer.byteLength(JSON.stringify(result)) > MAX_ANSWER) {
    if (!Array.isArray(result.items) || result.items.length < 2) throw Object.assign(new Error('This answer is too large.'), { code: 'answer_too_large' });
    const items = result.items.slice(0, Math.floor(result.items.length / 2));
    result = { ...result, items, nextOffset: result.offset + items.length, hasMore: true, pageSizeReduced: true };
  }
  return result;
}

/** @param {{ apple: object, apps: string[], now?: () => number }} options `apps`: what the owner left on, on this Mac */
export function createReads({ apple, apps, now = Date.now }) {
  const messageArgs = (params) => drop({
    ...page(params), chatGuid: params.chatGuid, handle: params.handle, isFromMe: params.isFromMe,
    since: iso(params.since), until: isoEnd(params.until), skip: codeFilter(params.figmentCodes), links: true,
  });
  const messagesOf = (params, result, extra) => ({ ...listOf(result, messageRow), ...extra, ...(params.figmentCodes ? { figmentCodesExcluded: true } : {}) });

  const operations = {
    messages: {
      'messages.chats': async (params) => ({ ...listOf(await apple.listConversations(page(params)), chatRow), historyComplete: true, ...(params.sort === 'recent' ? { order: 'recent' } : {}) }),
      'messages.chat': async ({ chatGuid }) => {
        const chat = await apple.getChat(chatGuid);
        if (!chat) throw new AppleError('not_found', 'There is no conversation with this id on this Mac.');
        return chatRow(chat);
      },
      'messages.list': async (params) => messagesOf(params, await apple.listMessages(messageArgs(params)), { historyComplete: true }),
      // One search of the reader goes through 40,000 messages. This goes on with older ones for some seconds.
      'messages.search': async (params) => {
        const args = { ...messageArgs(params), query: params.query };
        const end = now() + SEARCH_MS;
        const offset = params.offset ?? 0;
        let found = [];
        let scanned = 0;
        let result;
        let next = args;
        for (let round = 0; round < SEARCH_ROUNDS; round += 1) {
          result = await apple.searchMessages(next);
          found = [...found, ...result.data];
          scanned += result.scanned;
          if (result.hasMore || !result.older || now() >= end) break;
          next = { ...args, start: result.older.start, offset: result.older.offset, limit: args.limit - found.length || 1 };
          if (found.length >= args.limit) break;
        }
        const hasMore = result.hasMore || Boolean(result.older && found.length >= args.limit);
        return messagesOf(params, { data: found, offset, nextOffset: hasMore ? offset + found.length : null, hasMore }, { scanned, historyComplete: !result.older });
      },
    },
    contacts: {
      'contacts.list': async (params) => listOf(await apple.listContacts(drop({ ...page(params), query: params.query, full: params.fields !== 'compact' })), contactRow),
      'contacts.get': async ({ contactId }) => ({ contact: contactRow(await apple.getContact(contactId)) }),
      'contacts.resolve': async ({ handles }) => {
        const names = await apple.nameIndex();
        return { items: handles.slice(0, 100).map((handle) => ({ handle, name: names.lookupExact(handle) })) };
      },
    },
    notes: {
      'notes.folders': async (params) => listOf(await apple.listNoteFolders(page(params))),
      'notes.list': async (params) => listOf(await apple.listNotes(drop({ ...page(params), folderId: params.folderId, since: iso(params.since), until: isoEnd(params.until) }))),
      'notes.get': async ({ noteId }) => ({ note: { ...await apple.getNote(noteId), bodyAvailable: true } }),
      'notes.search': async (params) => listOf(await apple.searchNotes(drop({ ...page(params), query: params.query, folderId: params.folderId }))),
    },
    reminders: {
      'reminders.lists': async (params) => listOf(await apple.listReminderLists(page(params))),
      'reminders.list': async (params) => listOf(await apple.listReminders(drop({
        ...page(params), listId: params.listId, completed: params.completed, query: params.query,
        dueBefore: isoEnd(params.dueBefore), dueAfter: iso(params.dueAfter), full: params.fields !== 'compact',
      }))),
    },
  };
  // Asked now and then: is this Mac awake, and can the app still read Messages?
  const status = async () => {
    if (apps.includes('messages')) await apple.listConversations({ limit: 1 }).catch((error) => { if (error.code === 'permission_denied') throw error; });
    return {};
  };
  const mine = { 'messages.status': status };
  for (const app of APPS) if (apps.includes(app)) Object.assign(mine, operations[app]);

  return {
    operations: Object.keys(mine),
    // Never throws. An error is one word: no text of the Mac goes out with it.
    async answer(operation, params) {
      if (!Object.hasOwn(mine, operation)) return { ok: false, error: 'app_off' };
      try {
        return { ok: true, data: fit(await mine[operation](params)) };
      } catch (error) {
        const known = ['not_found', 'invalid_arguments', 'permission_denied', 'unavailable', 'answer_too_large', 'figment_codes_invalid'];
        return { ok: false, error: known.includes(error?.code) ? error.code : error?.code === 'locked' ? 'not_found' : 'failed' };
      }
    },
  };
}
