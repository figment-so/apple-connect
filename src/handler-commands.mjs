// apple-connect on …, and apple-connect handlers list|test|secret|remove.
// They only write handlers.json. The running server sees the change within a second.
import { isPhone } from './apple/util.mjs';
import { DIRECTIONS, EVENTS, describe, eventFor, forgetSecret, handlerProblem, matches, post, progressFile, readHandlers, run, secretOf, writeHandlers } from './handlers.mjs';
import { readJson } from './store.mjs';
import { randomToken } from './util.mjs';

export const ON_FLAGS = ['from', 'to', 'with', 'chat', 'direction', 'contains', 'post', 'run'];
const DIRECTION_OF = { from: 'received', to: 'sent', with: 'both' };
const USE = 'Use: apple-connect on message|reaction [--from <person>] --post <url> | --run <command>. More: https://github.com/figment-so/apple-connect#react-to-a-message';

// The numbers and addresses of a person who is given as a number, an address or a name in Contacts.
async function handlesOf(apple, person) {
  try { return [apple.normalizeRecipient(person)]; } catch { /* a local number, a short code or a name */ }
  const known = async () => (await apple.chatsForHandles([person])).length > 0;
  if (isPhone(person)) {
    if (/^\s*\d{3,6}\s*$/.test(person) || await known()) return [person.trim()];
    throw new Error(`Give the number with its country code, for example +39 347 123 4567: ${person}`);
  }
  const people = await apple.findPeople(person);
  const exact = people.filter(({ name }) => name?.toLowerCase() === person.trim().toLowerCase());
  const found = exact.length ? exact : people;
  if (found.length > 1) throw new Error(`More than one contact fits "${person}": ${found.map(({ name }) => name).join(', ')}. Give the full name or the number.`);
  if (found.length === 1) {
    if (!found[0].handles.length) throw new Error(`${found[0].name} has no number and no email address in Contacts.`);
    return found[0].handles.map((handle) => { try { return apple.normalizeRecipient(handle); } catch { return handle; } });
  }
  if (await known()) return [person.trim()]; // a sender name such as MYBANK
  throw new Error(`No contact has the name "${person}". Give a phone number or an email address.`);
}

async function chatOf(apple, wanted) {
  const direct = await apple.getChat(wanted);
  if (direct) return direct.guid;
  const found = [];
  for (let offset = 0; offset !== null;) {
    const page = await apple.listConversations({ limit: 100, offset });
    found.push(...page.data.filter((chat) => chat.displayName?.toLowerCase().includes(wanted.toLowerCase())));
    offset = page.nextOffset;
  }
  const exact = found.filter((chat) => chat.displayName.toLowerCase() === wanted.toLowerCase());
  const chats = exact.length ? exact : found;
  if (!chats.length) throw new Error(`No group has the name "${wanted}". Give the name of a group, or the chatGuid of a conversation.`);
  if (chats.length > 1) throw new Error(`More than one group fits "${wanted}". Give the chatGuid of one:\n${chats.map((chat) => `  ${chat.guid}  ${chat.displayName}`).join('\n')}`);
  return chats[0].guid;
}

export async function addHandler({ dir, apple, secrets, out, running }, words, flags) {
  for (const [name, value] of Object.entries(flags)) {
    if (!ON_FLAGS.includes(name)) throw new Error(`Unknown option: --${name}. ${USE}`);
    if (typeof value !== 'string' && !(DIRECTION_OF[name] && Array.isArray(value) && value.every((item) => typeof item === 'string'))) throw new Error(`Give --${name} one value.`);
    if (!String(value).trim()) throw new Error(`--${name} is empty.`);
  }
  if (words.length !== 1 || !EVENTS.includes(words[0])) throw new Error(USE);
  const by = Object.keys(DIRECTION_OF).filter((name) => flags[name] !== undefined);
  if (by.length > 1) throw new Error('Use only one of --from, --to and --with. --with means both directions.');
  if (by.length && flags.direction) throw new Error(`--${by[0]} already says the direction. Leave out --direction.`);
  if (flags.direction && !DIRECTIONS.includes(flags.direction)) throw new Error(`--direction is one of: ${DIRECTIONS.join(', ')}`);
  const people = [];
  for (const person of by.length ? [flags[by[0]]].flat() : []) people.push(...await handlesOf(apple, person));
  const entry = {
    id: randomToken(6).toLowerCase().replace(/[^a-z0-9]/g, '0'),
    on: words[0],
    direction: by.length ? DIRECTION_OF[by[0]] : flags.direction ?? 'received',
    ...(people.length && { people: [...new Set(people)] }),
    ...(flags.chat && { chat: await chatOf(apple, flags.chat) }),
    ...(flags.contains && { contains: flags.contains }),
    ...(flags.post && { post: flags.post }),
    // The folder and the PATH of now: a command that works here also works when Apple Connect starts at login.
    ...(flags.run && { run: flags.run, cwd: process.cwd(), path: process.env.PATH }),
    createdAt: new Date().toISOString(),
  };
  const problem = handlerProblem(entry);
  if (problem) throw new Error(`${problem} ${USE}`);
  const list = readHandlers(dir);
  const secret = entry.post && secretOf(secrets, entry.id);
  writeHandlers(dir, [...list, entry]);
  out(`Handler ${list.length + 1}: ${describe(entry, flags.chat)}`);
  if (secret) out(`Secret, to check that an event is real: ${secret}`);
  if (entry.post?.startsWith('http:') && !/^http:\/\/(localhost|127\.|\[::1\])/.test(entry.post)) out('This address is http, so the messages travel without encryption.');
  out(`Try it with a made-up message: apple-connect handlers test ${list.length + 1}`);
  if (!await running()) out('It works while Apple Connect runs. Start it with: apple-connect start');
}

// A made-up message that this handler wants.
function sample(handler, now) {
  const mine = handler.direction === 'sent';
  const person = handler.people?.[0] ?? '+15550100001';
  return {
    guid: `TEST-${randomToken(8)}`, text: `This is a test from Apple Connect.${handler.contains ? ` ${handler.contains}` : ''}`, date: new Date(now).toISOString(),
    isFromMe: mine, handle: mine ? null : person, chatGuid: handler.chat ?? `iMessage;-;${person}`, chatIdentifier: person, isGroup: false, service: 'iMessage',
    ...(handler.on === 'reaction' && { reaction: 'like', associatedMessageGuid: 'p:0/TEST', associatedMessageType: 2001 }),
  };
}

export async function handlerCommand({ dir, apple, secrets, out }, words) {
  const [what = 'list', number] = words;
  const list = readHandlers(dir);
  if (what === 'list') {
    if (!list.length) { out('No handlers yet. Example: apple-connect on message --run ./handler.sh'); return; }
    const { handlers = {} } = readJson(progressFile(dir), {});
    for (const [index, entry] of list.entries()) {
      const problem = handlerProblem(entry);
      if (problem) { out(`${index + 1}  not used: ${problem}`); continue; }
      const chat = entry.chat && await apple.getChat(entry.chat).catch(() => null);
      const { last, waiting = [] } = handlers[entry.id] ?? {};
      const state = [last && `last: ${last.result}, ${new Date(last.at).toLocaleString()}`, waiting.length && `${waiting.length} waiting`].filter(Boolean).join('; ');
      out(`${index + 1}  ${describe(entry, chat?.displayName)}${state ? `  (${state})` : ''}`);
    }
    return;
  }
  if (!['test', 'secret', 'remove'].includes(what)) throw new Error('Use: apple-connect handlers list|test|secret|remove <number>');
  const entry = /^\d+$/.test(number ?? '') ? list[Number(number) - 1] : undefined;
  if (!entry) throw new Error('Give the number of the handler: apple-connect handlers');
  if (what === 'remove') {
    writeHandlers(dir, list.filter((other) => other !== entry));
    if (entry?.post && entry.id) forgetSecret(secrets, entry.id);
    out(`Removed handler ${number}.`);
    return;
  }
  const problem = handlerProblem(entry);
  if (problem) throw new Error(problem);
  if (what === 'secret') {
    if (!entry.post) throw new Error('This handler runs a command. It has no secret.');
    out(secretOf(secrets, entry.id));
    return;
  }
  const now = Date.now();
  const message = sample(entry, now);
  if (!matches(entry, message, apple.samePerson)) throw new Error('This handler cannot start: its filters do not fit together.');
  const event = { ...eventFor(entry, message, { now }), test: true };
  const answer = entry.run ? await run(entry, event, { output: 'inherit' }) : await post(entry.post, event, secretOf(secrets, entry.id), { now });
  out(`${answer.ok ? 'It works' : 'It failed'}: ${answer.result}.`);
  if (!answer.ok) process.exitCode = 1;
}

export const dropHandlerSecrets = (dir, secrets) => { for (const entry of readHandlers(dir)) if (entry?.id && entry.post) forgetSecret(secrets, entry.id); };
