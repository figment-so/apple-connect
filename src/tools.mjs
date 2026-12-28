// The tools an assistant sees. Names and inputs match hosted Apple Connect (figment.so).
import { SCOPES } from './oauth.mjs';
import { AppleError } from './apple/index.mjs';
import { digitsOf, isPhone } from './apple/util.mjs';
import { createFeed } from './feed.mjs';
import { matches } from './handlers.mjs';
import { SendError } from './sending.mjs';
import { MINUTE, VERSION } from './util.mjs';

// Inputs. The lists take limit, offset and cursor directly.
const paged = (max) => ({
  limit: { type: 'integer', minimum: 1, maximum: max },
  offset: { type: 'integer', minimum: 0, maximum: 1_000_000 },
  cursor: { type: 'string', minLength: 1, maxLength: 200, description: 'nextCursor of the page before. Replaces offset.' },
});
const fields = { type: 'string', enum: ['compact', 'full'] };
const isoDate = { type: 'string', minLength: 1, maxLength: 40, description: 'ISO 8601 time, for example 2026-01-31T00:00:00Z. The exact time counts too.' };
const chatGuid = { type: 'string', minLength: 1, maxLength: 512 };
const filters = {
  since: isoDate, until: isoDate,
  handle: { type: 'string', minLength: 1, maxLength: 320, description: 'Phone number or email. Gives what this person sent; with isFromMe true, what the owner sent to them.' },
  isFromMe: { type: 'boolean' },
};
const object = (properties = {}, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const HOSTED_ONLY_SCOPES = ['calendar:read', 'contacts:write'];
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

// Assistants end a call after about a minute, and so does the Cloudflare relay.
const WAIT_MAX_S = 50;
const MAX_WAITS = 20;

// name, title, description, needed scope, input schema, hints
const TOOLS = [
  ['figment_get_account_status', 'Account status', 'Says which apps this Mac can read now, and why not if one cannot.', null, object(), READ],
  ['figment_get_messages_connection', 'Messages connection', 'Says if Messages is ready and how sending works for this bot: not_allowed, approve_each or without_asking.', null, object(), READ],
  ['figment_list_conversations', 'List conversations', 'Lists Messages conversations, newest activity first.', 'messages:read',
    object({ ...paged(50), fields, sort: { type: 'string', enum: ['default', 'recent'] } }), READ],
  ['figment_find_person', 'Find a person', 'Finds the conversations with a person by name, phone number or email, or a group by its name. Names of people need Contacts access.', 'messages:read',
    object({ person: { type: 'string', minLength: 1, maxLength: 256 } }, ['person']), READ],
  ['figment_list_messages', 'List messages', 'Lists messages, newest first, in one conversation (chatGuid) or in all. nextSince is the since for the next check for new messages.', 'messages:read',
    object({ chatGuid, ...paged(50), ...filters, fields }), READ],
  ['figment_search_messages', 'Search messages', 'Searches message text. Not case sensitive. While hasMore is true, nextCursor goes on in older messages.', 'messages:read',
    object({ query: { type: 'string', minLength: 1, maxLength: 256 }, chatGuid, ...paged(50), ...filters, fields }, ['query']), READ],
  ['figment_wait_for_message', 'Wait for a message', 'Waits until a new message comes and gives it at once: from everyone, or only from these people or in this conversation. Use it to go on when somebody replies. '
    + 'When nothing comes, timedOut is true: call it again with the cursor of the result, so that no message is missed. Without cursor and since it waits for messages from now on.', 'messages:read',
    object({
      from: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', minLength: 1, maxLength: 320 }, description: 'Phone numbers with the country code, or email addresses. Any one of them counts.' },
      chatGuid, contains: { type: 'string', minLength: 1, maxLength: 256, description: 'Only messages with this text. Not case sensitive.' },
      timeoutSeconds: { type: 'integer', minimum: 1, maximum: WAIT_MAX_S, description: 'Default 45.' },
      since: { ...isoDate, description: 'For the first call: also messages from this time on, for example the time of your question.' },
      cursor: { type: 'string', minLength: 1, maxLength: 200, description: 'cursor of the result before. Replaces since.' },
    }), READ],
  ['figment_send_message', 'Send a message', 'Sends one text. Give chatGuid for an existing conversation, or "to" (phone with its country code, for example +1..., or email) for a person. '
    + 'If the result state is approval_required, give the owner the approvalUrl and then check figment_get_send_status. One idempotencyKey sends at most once.', 'messages:send',
    object({
      chatGuid, to: { type: 'string', minLength: 3, maxLength: 320 },
      service: { type: 'string', enum: ['iMessage', 'SMS', 'RCS'], description: 'Only with "to". Default iMessage.' },
      text: { type: 'string', minLength: 1, maxLength: 10000 }, idempotencyKey: { type: 'string', minLength: 1, maxLength: 128 },
    }, ['text', 'idempotencyKey']), { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }],
  ['figment_get_send_status', 'Send status', 'Says what happened to a send: approval_required, denied, expired, submitted, delivered, read, failed or unknown.', 'messages:send',
    object({ idempotencyKey: { type: 'string', minLength: 1, maxLength: 128 } }, ['idempotencyKey']), READ],
  ['figment_request_access', 'Ask for more access', 'Asks the owner for more access. Give the owner the approvalUrl from the result.', null,
    object({ scopes: { type: 'array', minItems: 1, maxItems: 5, uniqueItems: true, items: { type: 'string', enum: SCOPES } }, reason: { type: 'string', maxLength: 200 } }, ['scopes']),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false }],
  ['figment_get_access_request', 'Access request status', 'Says if the owner allowed an access request: approval_required, approved, denied or expired.', null,
    object({ requestId: { type: 'string', minLength: 4, maxLength: 80 } }, ['requestId']), READ],
  ['figment_list_contacts', 'List contacts', 'Lists or searches Contacts by name, organization, phone or email.', 'contacts:read',
    object({ query: { type: 'string', maxLength: 256 }, ...paged(100), fields }), READ],
  ['figment_get_contact', 'Get a contact', 'Gives the full card of one contact.', 'contacts:read',
    object({ contactId: { type: 'string', minLength: 1, maxLength: 200 } }, ['contactId']), READ],
  ['figment_list_note_folders', 'List note folders', 'Lists the folders of Notes.', 'notes:read', object({ ...paged(100) }), READ],
  ['figment_list_notes', 'List notes', 'Lists notes with title and first line, newest change first. Locked notes are left out.', 'notes:read',
    object({ folderId: { type: 'string', maxLength: 200 }, since: isoDate, until: isoDate, ...paged(100), fields }), READ],
  ['figment_get_note', 'Get a note', 'Gives the text of one note.', 'notes:read',
    object({ noteId: { type: 'string', minLength: 1, maxLength: 200 } }, ['noteId']), READ],
  ['figment_search_notes', 'Search notes', 'Searches note titles and text.', 'notes:read',
    object({ query: { type: 'string', minLength: 1, maxLength: 256 }, folderId: { type: 'string', maxLength: 200 }, ...paged(100), fields }, ['query']), READ],
  ['figment_list_reminder_lists', 'List reminder lists', 'Lists the lists of Reminders.', 'reminders:read', object({ ...paged(100) }), READ],
  ['figment_list_reminders', 'List reminders', 'Lists reminders. Open ones by default, the nearest due date first. completed: true gives the completed ones, the latest first.', 'reminders:read',
    object({
      listId: { type: 'string', maxLength: 200 }, completed: { type: 'boolean' }, dueBefore: isoDate, dueAfter: isoDate,
      query: { type: 'string', maxLength: 256 }, ...paged(100), fields,
    }), READ],
].map(([name, title, description, scope, inputSchema, annotations]) => ({
  name, title, description, scope, inputSchema, accepts: accepted(name, inputSchema), annotations: { title, ...annotations },
}));

// What a call may hold: the published inputs, and some more that need no place in the list:
// limit and offset inside `page`, filters inside `filters`, and hosted inputs that get a clear "not available here".
function accepted(name, schema) {
  const { properties } = schema;
  const more = {};
  if (properties.limit) more.page = object({ limit: { ...properties.limit, maximum: 100 }, offset: properties.offset });
  if (properties.isFromMe) more.filters = object(filters);
  if (name === 'figment_send_message') {
    const text = { type: 'string', maxLength: 2048 };
    more.attachment = object({ url: text, handle: text, filename: text });
  }
  if (name === 'figment_request_access') {
    more.scopes = { ...properties.scopes, maxItems: 7, items: { type: 'string', enum: [...SCOPES, ...HOSTED_ONLY_SCOPES] } };
  }
  return { ...schema, properties: { ...properties, ...more } };
}

// A small check of the arguments against the schema above. Returns a plain sentence, or null.
export function schemaProblem(schema, value, where = 'arguments') {
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return `${where} must be an object.`;
    for (const key of schema.required ?? []) if (value[key] === undefined) return `${where === 'arguments' ? '' : `${where}.`}${key} is required.`;
    for (const [key, item] of Object.entries(value)) {
      const rule = Object.hasOwn(schema.properties ?? {}, key) ? schema.properties[key] : null;
      if (!rule) return `${where === 'arguments' ? '' : `${where}.`}${key} is not a known field. Known: ${Object.keys(schema.properties ?? {}).join(', ') || 'none'}.`;
      const problem = schemaProblem(rule, item, where === 'arguments' ? key : `${where}.${key}`);
      if (problem) return problem;
    }
    return null;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return `${where} must be a list.`;
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) return `${where} must have ${schema.minItems ?? 0} to ${schema.maxItems} items.`;
    if (schema.uniqueItems && new Set(value).size !== value.length) return `${where} must not repeat an item.`;
    for (const item of value) { const problem = schemaProblem(schema.items, item, where); if (problem) return problem; }
    return null;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return `${where} must be text.`;
    if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) return `${where} must be ${schema.minLength ?? 0} to ${schema.maxLength} characters.`;
    if (schema.enum && !schema.enum.includes(value)) return `${where} must be one of: ${schema.enum.join(', ')}.`;
    return null;
  }
  if (schema.type === 'integer') {
    if (!Number.isInteger(value) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) return `${where} must be a whole number from ${schema.minimum} to ${schema.maximum}.`;
    return null;
  }
  if (schema.type === 'boolean') return typeof value === 'boolean' ? null : `${where} must be true or false.`;
  return null;
}

class ToolError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}

// The arguments with `page` and `filters` opened. Throws a sentence when one input is there twice.
function flat({ page, filters: nested, ...args }) {
  for (const [key, value] of Object.entries({ ...page, ...nested })) {
    if (args[key] !== undefined) throw new ToolError('invalid_arguments', `Give ${key} only once.`);
    args[key] = value;
  }
  return args;
}

// A page cursor holds the next offset and, for a long search, the row where it goes on. Assistants do not read it.
const writeCursor = (offset, start) => Buffer.from(JSON.stringify([offset, ...(start ? [start.ms, start.id] : [])])).toString('base64url');
function readCursor(cursor) {
  let parts;
  try { parts = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { parts = null; }
  if (!Array.isArray(parts) || ![1, 3].includes(parts.length) || !parts.every(Number.isSafeInteger) || parts[0] < 0) {
    throw new ToolError('invalid_cursor', 'This cursor is not valid. Use the nextCursor of the page before, or no cursor for the first page.');
  }
  return { offset: parts[0], ...(parts.length === 3 && { start: { ms: parts[1], id: parts[2] } }) };
}
function paging({ limit, offset = 0, cursor }, normal = 50) {
  return { limit: limit ?? normal, offset, ...(cursor !== undefined && readCursor(cursor)) };
}
const MESSAGES_PAGE = 20;

// The page fields of every list.
function listed({ older, ...result }, { start } = {}) {
  const nextCursor = result.hasMore ? writeCursor(result.nextOffset, start) : older ? writeCursor(older.offset, older.start) : null;
  return { ...result, hasMore: nextCursor !== null, nextCursor, total: result.total ?? null, mode: 'live' };
}

// A time as milliseconds. A time without a zone is UTC. Text of digits only is milliseconds since 1970.
function timeOf(value, name) {
  const noZone = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(value);
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(noZone ? `${value.replace(' ', 'T')}Z` : value);
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > Date.UTC(2100, 0, 1)) throw new ToolError('invalid_filter', `${name} must be an ISO 8601 time, for example 2026-01-31T00:00:00Z.`);
  return ms;
}
// A time range where both ends count. The readers leave out the end itself, so they get one millisecond more.
function range(args, from, to) {
  const start = args[from] === undefined ? undefined : timeOf(args[from], from);
  const end = args[to] === undefined ? undefined : timeOf(args[to], to);
  if (start > end) throw new ToolError('invalid_filter', `${from} must not be later than ${to}.`);
  return {
    ...(start !== undefined && { [from]: new Date(start).toISOString() }),
    ...(end !== undefined && { [to]: new Date(end + 1).toISOString() }),
  };
}
function messageFilters(args) {
  if (args.handle?.trim() === '') throw new ToolError('invalid_filter', 'handle must be a phone number or an email address.');
  const isFromMe = args.isFromMe ?? (args.handle === undefined ? undefined : false);
  return { chatGuid: args.chatGuid, handle: args.handle, isFromMe, ...range(args, 'since', 'until') };
}

// Phones and emails as plain text; a full card also has them with their labels.
const contactRow = (person, full) => ({
  ...person, phones: person.phones.map((item) => item.value), emails: person.emails.map((item) => item.value),
  ...(full && { phoneNumbers: person.phones, emailAddresses: person.emails }),
});

const NOT_FOUND = {
  figment_list_messages: 'chat_not_found', figment_search_messages: 'chat_not_found', figment_send_message: 'chat_not_found',
  figment_get_send_status: 'action_not_found', figment_get_access_request: 'access_request_not_found',
  figment_get_contact: 'contact_not_found', figment_get_note: 'note_not_found',
};
// "ready" means that this Mac can read Messages now.
const READY = { state: 'ready', message: null, account_status: { state: 'ready' } };
const messagesState = (check) => (check.ok ? READY : { state: 'pending', message: check.message, account_status: { state: 'attention' } });

export function createTools({ apple, oauth, sending, clock, log = () => {}, waitPollMs = 1000 }) {
  let waits = 0;
  // Names for phone numbers and emails, when the bot may read Contacts. Kept one minute.
  let names = { at: 0, index: null };
  async function contactNames(grant, handles) {
    if (!grant.scopes.includes('contacts:read')) return undefined;
    try {
      if (!names.index || clock() - names.at > MINUTE) names = { at: clock(), index: await apple.nameIndex() };
    } catch { return undefined; }
    const out = {};
    for (const handle of new Set(handles.filter(Boolean))) {
      const name = names.index.lookupExact(handle);
      if (name) out[handle] = name;
    }
    return out;
  }
  const withNames = async (grant, result, handlesOf) => {
    const found = await contactNames(grant, result.data.flatMap(handlesOf));
    return found ? { ...result, contactNames: found } : result;
  };

  // Conversations and messages: 20 rows a page when the assistant gives no limit.
  async function messageRead(grant, args, read, handlesOf) {
    const page = paging(args, MESSAGES_PAGE);
    return { ...await withNames(grant, listed(await read(page), page), handlesOf), ...READY };
  }
  const dataRead = async (args, read) => listed(await read(paging(args)));
  const one = (data) => ({ data, mode: 'live' });
  const sendResult = (view) => ({ ...view, data: view, mode: 'live' });

  // A number whose country is not certain stays as it is saved; the send then finds or refuses it.
  const plainHandle = (handle) => { try { return apple.normalizeRecipient(handle); } catch { return handle; } };

  // The people that a text can mean, and how Contacts was used for it.
  async function peopleFor(grant, person) {
    let handle = null;
    try { handle = apple.normalizeRecipient(person); } catch { if (isPhone(person) && digitsOf(person).length >= 7) handle = person; } // else a name
    if (handle) return { contacts: 'not_needed', people: [{ name: null, handles: [handle] }] };
    if (!grant.scopes.includes('contacts:read')) {
      return {
        contacts: 'scope_required', people: [], missingScope: 'contacts:read', requestTool: 'figment_request_access',
        note: 'The name of a person needs Contacts access; only group names were compared. Give a phone number or email, or ask the owner with figment_request_access (contacts:read).',
      };
    }
    try {
      const people = await apple.findPeople(person);
      return { contacts: 'searched', people: people.map(({ name, handles }) => ({ name, handles: [...new Set(handles.map(plainHandle))] })) };
    } catch (error) {
      if (!(error instanceof AppleError)) throw error;
      return { contacts: error.code, people: [], note: `Contacts could not be read. ${error.message}` };
    }
  }

  const handlers = {
    async figment_get_account_status(_args, grant) {
      const check = await apple.check();
      const service = (name, scope) => ({ allowed: grant.scopes.includes(scope), ready: check[name].ok, ...(check[name].ok ? {} : { message: check[name].message }) });
      return {
        ...messagesState(check.messages),
        selfHosted: true, version: VERSION,
        services: {
          messages: service('messages', 'messages:read'), contacts: service('contacts', 'contacts:read'),
          notes: service('notes', 'notes:read'), reminders: service('reminders', 'reminders:read'),
        },
      };
    },
    async figment_get_messages_connection(_args, grant) {
      const { messages } = await apple.check();
      const sendingMode = !grant.scopes.includes('messages:send') ? 'not_allowed' : grant.sendMode === 'auto' ? 'without_asking' : 'approve_each';
      return { ...messagesState(messages), historyComplete: true, sending: sendingMode, connection: { mode: 'live', sending: sendingMode } };
    },
    figment_list_conversations: (args, grant) => messageRead(grant, args, apple.listConversations, (row) => row.participants),
    async figment_find_person({ person }, grant) {
      const wanted = person.trim();
      if (!wanted) throw new ToolError('invalid_query', 'person must not be empty.');
      const found = await peopleFor(grant, wanted);
      const handles = found.people.flatMap((entry) => entry.handles);
      let chats = [];
      let complete = ['searched', 'not_needed'].includes(found.contacts) && found.people.length < 20; // findPeople gives at most 20
      if (handles.length) chats = await apple.chatsForHandles(handles);
      else {
        // No person has this name: it can be the name of a group.
        const recent = await apple.listConversations({ limit: 100 });
        chats = recent.data.filter((chat) => chat.displayName?.toLowerCase().includes(wanted.toLowerCase()));
        complete &&= !recent.hasMore;
      }
      const names = await contactNames(grant, chats.flatMap((chat) => chat.participants)) ?? {};
      const note = found.note ?? (chats.length ? null
        : handles.length ? 'No conversation with this person yet. You can still send with "to"; a number needs its country code.' : 'No contact and no group has this name.');
      return {
        data: chats.map((chat) => ({
          chatGuid: chat.guid, isGroup: chat.isGroup,
          name: chat.displayName ?? chat.participants.map((handle) => names[handle] ?? handle).join(', '),
          handle: chat.isGroup ? null : chat.participants[0] ?? chat.chatIdentifier, latest: chat.lastMessage,
        })),
        ...found, complete, ...(note && { note }), ...READY,
      };
    },
    async figment_list_messages(args, grant) {
      const filter = messageFilters(args);
      const result = await messageRead(grant, args, (page) => apple.listMessages({ ...filter, ...page }), (row) => [row.handle]);
      if (result.offset > 0 || filter.until) return result;
      // The time of the newest message, for the next check. Without a message, the since of this call.
      const nextSince = result.data[0]?.date ?? filter.since;
      return nextSince ? { ...result, nextSince } : result;
    },
    figment_search_messages(args, grant) {
      const filter = messageFilters(args);
      return messageRead(grant, args, (page) => apple.searchMessages({ query: args.query, ...filter, ...page }), (row) => [row.handle]);
    },
    async figment_wait_for_message({ from: people, chatGuid: chat, contains, timeoutSeconds = 45, since, cursor }, grant) {
      const wantedPeople = people?.map(plainHandle);
      for (const person of wantedPeople ?? []) {
        // A name would never match. A sender such as MYBANK is known only from its messages.
        if (!isPhone(person) && !person.includes('@') && !(await apple.chatsForHandles([person])).length) {
          throw new ToolError('invalid_arguments', `from takes phone numbers and email addresses, not names: ${person}. figment_find_person gives the number of a person.`);
        }
      }
      const start = since === undefined ? undefined : new Date(timeOf(since, 'since')).toISOString();
      if (waits >= MAX_WAITS) throw new ToolError('rate_limited', 'Too many calls wait now. Use one call for all people: from takes a list.');
      if (chat !== undefined && !await apple.getChat(chat)) throw new ToolError('chat_not_found', 'There is no conversation with this id on this Mac.');
      let after = cursor !== undefined ? readCursor(cursor).offset : start ? await apple.rowIdBefore(start) : await apple.lastRowId();
      const wanted = (message) => message && !message.isFromMe && (cursor !== undefined || !start || message.date >= start)
        && ['message', 'reaction'].some((on) => matches({ on, people: wantedPeople, chat, contains }, message, apple.samePerson));
      const feed = createFeed({ apple });
      const end = Date.now() + timeoutSeconds * 1000;
      const found = [];
      waits += 1;
      try {
        for (;;) {
          if (grant.removed) throw new ToolError('access_removed', 'The owner removed this bot.');
          while (await feed.changed()) {
            const rows = await feed.read(after);
            for (const { rowId, message } of rows) {
              after = rowId;
              if (wanted(message)) found.push(message);
              if (found.length === MESSAGES_PAGE) break;
            }
            if (!rows.length || found.length || Date.now() >= end) break;
            feed.again(); // there can be more rows than one read gives
          }
          if (found.length || Date.now() >= end) break;
          await new Promise((resolve) => setTimeout(resolve, Math.min(waitPollMs, Math.max(1, end - Date.now()))));
        }
      } finally { waits -= 1; }
      return { ...await withNames(grant, { data: found }, (row) => [row.handle]), timedOut: !found.length, cursor: writeCursor(after), mode: 'live' };
    },
    async figment_send_message(args, grant, base) {
      if (Boolean(args.chatGuid) === Boolean(args.to)) throw new ToolError('invalid_arguments', 'Give exactly one of chatGuid or to.');
      if (args.service && !args.to) throw new ToolError('invalid_arguments', 'service works only together with "to".');
      if (args.attachment) throw new ToolError('attachments_not_available', 'Nothing was sent. This server cannot send files. The text alone works.');
      return sendResult(await sending.send(grant, args, base));
    },
    figment_get_send_status: async (args, grant, base) => sendResult(await sending.status(grant, args.idempotencyKey, base)),
    async figment_request_access(args, grant, base) {
      const scopes = args.scopes.filter((scope) => HOSTED_ONLY_SCOPES.includes(scope));
      if (scopes.length) throw new ToolError('scope_unavailable', `This server does not have ${scopes.join(', ')}.`, { scopes, requestable: SCOPES });
      return oauth.requestAccess(grant, args.scopes, args.reason, base);
    },
    async figment_get_access_request(args, grant) {
      const found = oauth.accessRequestState(grant, args.requestId);
      if (!found) throw new ToolError('not_found', 'No access request has this requestId.');
      return found;
    },
    async figment_list_contacts(args) {
      const full = args.fields === 'full';
      const result = await dataRead(args, (page) => apple.listContacts({ query: args.query, full, ...page }));
      return { ...result, data: result.data.map((person) => contactRow(person, full)) };
    },
    figment_get_contact: async (args) => one(contactRow(await apple.getContact(args.contactId), true)),
    figment_list_note_folders: (args) => dataRead(args, apple.listNoteFolders),
    figment_list_notes: async (args) => dataRead(args, (page) => apple.listNotes({ folderId: args.folderId, ...range(args, 'since', 'until'), ...page })),
    figment_get_note: async (args) => one({ ...await apple.getNote(args.noteId), bodyAvailable: true }),
    figment_search_notes: (args) => dataRead(args, (page) => apple.searchNotes({ query: args.query, folderId: args.folderId, ...page })),
    figment_list_reminder_lists: (args) => dataRead(args, apple.listReminderLists),
    figment_list_reminders: async (args) => dataRead(args, (page) => apple.listReminders({
      listId: args.listId, completed: args.completed ?? false, ...range(args, 'dueAfter', 'dueBefore'),
      query: args.query, full: args.fields === 'full', ...page,
    })),
  };

  // The list is the same for every bot (assistants cache it); a tool the bot may not use says so.
  function list(grant) {
    return TOOLS.map(({ name, title, description, scope, inputSchema, annotations }) => ({
      name, title, inputSchema, annotations,
      description: scope && !grant.scopes.includes(scope) ? `${description} Needs ${scope}: ask the owner with figment_request_access.` : description,
    }));
  }

  const success = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
  const failure = (error, message, extra = {}) => {
    const data = { error, message, ...extra };
    return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: true };
  };

  // Returns { result } for the assistant, or { invalid: sentence } for bad arguments.
  async function call(grant, name, args, base) {
    const tool = TOOLS.find((entry) => entry.name === name);
    if (!tool) return { invalid: `No tool has the name ${name}.` };
    const problem = schemaProblem(tool.accepts, args ?? {});
    // With a file the text may be empty; the answer is then about the file.
    if (problem && !(args?.attachment && args.text === '' && !schemaProblem(tool.accepts, { ...args, text: 'x' }))) return { invalid: problem };
    if (tool.scope && !grant.scopes.includes(tool.scope)) {
      return { result: failure('scope_required', `The owner did not allow ${tool.scope} for this bot. Ask with figment_request_access.`, { scope: tool.scope, requestTool: 'figment_request_access' }) };
    }
    try {
      const input = flat(args ?? {});
      if (input.query?.trim() === '') throw new ToolError('invalid_query', 'query must not be empty.');
      return { result: success(await handlers[name](input, grant, base)) };
    } catch (error) {
      if (error instanceof ToolError || error instanceof SendError || error instanceof AppleError) {
        const code = error.code === 'not_found' ? NOT_FOUND[name] : error.code;
        return { result: failure(code ?? 'failed', error.message, error.extra) };
      }
      log(`tool ${name} failed: ${error?.stack ?? error}`);
      return { result: failure('internal_error', 'The Mac could not do this. Look at the Apple Connect window on the Mac.') };
    }
  }

  const instructions = (grant) => [
    'Apple Connect, self-hosted: this server runs on the owner\'s own Mac and reaches the Messages, Contacts, Notes and Reminders of the Apple Account on that Mac.',
    'Contacts, Notes and Reminders are read only.',
    'A send may need the owner\'s approval: give the owner the approvalUrl, then check figment_get_send_status with the same idempotencyKey. Use a new idempotencyKey only for a new message.',
    `This bot has: ${grant.scopes.join(', ') || 'nothing'}.`,
    `It does not have: ${SCOPES.filter((scope) => !grant.scopes.includes(scope)).join(', ') || 'nothing'}. The owner can allow more after figment_request_access.`,
  ].join(' ');

  return { list, call, instructions };
}
