// Reads people and companies from the Contacts databases. There is one database
// for "On My Mac" and one per account (iCloud, Google, ...).
import { readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isPermissionError, literal, openStore, optional, permissionDenied } from './db.mjs';
import {
  AppleError, appleMsToIso, coreDataMsSql, digitsOf, exactPerson, handleKey, matcher, pageArgs, pageOfAll, requireText,
} from './util.mjs';

const FILE = 'AddressBook-v22.abcddb';
const MISSING = 'Contacts has no data on this Mac yet. Open the Contacts app once.';

// Apple stores its own labels as `_$!<Mobile>!$_` and custom ones as plain text.
const cleanLabel = (label) => (label ? label.replace(/^_\$!<(.*)>!\$_$/, (_, name) => name.toLowerCase()) : null);

// Contacts writes a birthday at 12:00 or 00:00 UTC. Any other time could be the
// day before or after, so it gives no birthday. Year 1604 means "no year".
function birthdayOf(ms) {
  const iso = appleMsToIso(ms);
  if (!iso || !/T(12|00):00:00\.000Z$/.test(iso) || iso.length !== 24) return undefined;
  const day = iso.slice(0, 10);
  return day.startsWith('1604-') ? `-${day.slice(4)}` : day;
}

export function createContacts({ sqliteBin, dir, region }) {
  const stores = new Map(); // Keeps the column cache of each file.

  async function openStores() {
    let sources = [];
    try {
      sources = await readdir(join(dir, 'Sources'));
    } catch (error) {
      if (isPermissionError(error)) throw permissionDenied();
    }
    const paths = [join(dir, FILE), ...sources.sort().map((name) => join(dir, 'Sources', name, FILE))].filter((path) => existsSync(path));
    if (paths.length === 0) {
      // existsSync is also false for "not allowed"; reading the folder tells.
      await readdir(dir).catch((error) => { if (isPermissionError(error)) throw permissionDenied(); });
      throw new AppleError('unavailable', MISSING);
    }
    return paths.map((path) => {
      if (!stores.has(path)) stores.set(path, openStore(sqliteBin, path, MISSING));
      return stores.get(path);
    });
  }

  // Rows of a detail table (phones, emails, ...), grouped by owner.
  async function details(store, table, names) {
    const cols = await store.columns(table);
    const byOwner = new Map();
    if (!cols.has('ZOWNER')) return byOwner;
    const col = optional(cols, 't');
    const order = cols.has('ZORDERINGINDEX') ? 't.ZORDERINGINDEX, t.Z_PK' : 't.Z_PK';
    const rows = await store.all(`SELECT t.ZOWNER AS owner, ${col('ZLABEL')} AS label,
      ${Object.entries(names).map(([name, column]) => `${col(column)} AS ${name}`).join(', ')} FROM ${table} t ORDER BY ${order}`);
    for (const { owner, label, ...values } of rows) {
      if (!byOwner.has(owner)) byOwner.set(owner, []);
      byOwner.get(owner).push({ label: cleanLabel(label), ...values });
    }
    return byOwner;
  }

  async function readStore(store) {
    const entity = await store.entity('ABCDContact');
    if (entity === null) return [];
    const col = optional(await store.columns('ZABCDRECORD'), 'r');
    const noteCols = await store.columns('ZABCDNOTE');
    const note = noteCols.has('ZCONTACT') ? '(SELECT n.ZTEXT FROM ZABCDNOTE n WHERE n.ZCONTACT = r.Z_PK LIMIT 1)' : 'NULL';
    const [rows, phones, emails, addresses, urls] = await Promise.all([
      store.all(`SELECT r.Z_PK AS pk, r.ZUNIQUEID AS id, ${col('ZFIRSTNAME')} AS firstName, ${col('ZLASTNAME')} AS lastName,
        ${col('ZMIDDLENAME')} AS middleName, ${col('ZNICKNAME')} AS nickname, ${col('ZORGANIZATION')} AS organization,
        ${col('ZJOBTITLE')} AS jobTitle, ${col('ZDEPARTMENT')} AS department, ${coreDataMsSql(col('ZBIRTHDAY'))} AS birthdayMs,
        ${note} AS note FROM ZABCDRECORD r WHERE r.Z_ENT = ${literal(entity)} AND r.ZUNIQUEID IS NOT NULL`),
      details(store, 'ZABCDPHONENUMBER', { value: 'ZFULLNUMBER' }),
      details(store, 'ZABCDEMAILADDRESS', { value: 'ZADDRESS' }),
      details(store, 'ZABCDPOSTALADDRESS', {
        street: 'ZSTREET', city: 'ZCITY', state: 'ZSTATE', postalCode: 'ZZIPCODE', country: 'ZCOUNTRYNAME',
      }),
      details(store, 'ZABCDURLADDRESS', { value: 'ZURL' }),
    ]);
    return rows.map(({ pk, birthdayMs, ...person }) => ({
      ...person,
      birthday: birthdayOf(birthdayMs),
      phones: (phones.get(pk) ?? []).filter((phone) => phone.value),
      emails: (emails.get(pk) ?? []).filter((email) => email.value),
      addresses: addresses.get(pk) ?? [],
      urls: (urls.get(pk) ?? []).filter((url) => url.value),
    }));
  }

  // Everybody, once. The same person can be in two databases: the first one
  // wins, and phones and emails that only the second one has are added.
  async function readPeople() {
    const people = new Map();
    for (const person of (await Promise.all((await openStores()).map(readStore))).flat()) {
      const known = people.get(person.id);
      if (!known) people.set(person.id, person);
      else for (const list of ['phones', 'emails']) {
        const keys = new Set(known[list].map((item) => handleKey(item.value)));
        known[list].push(...person[list].filter((item) => !keys.has(handleKey(item.value))));
      }
    }
    for (const person of people.values()) {
      person.name = [person.firstName, person.lastName].filter(Boolean).join(' ')
        || person.nickname || person.organization || person.emails[0]?.value || person.phones[0]?.value || '';
    }
    return [...people.values()];
  }

  const compact = (person) => ({
    id: person.id,
    name: person.name,
    organization: person.organization || null,
    phones: person.phones,
    emails: person.emails,
    hasNote: Boolean(person.note),
  });

  const full = (person) => ({
    ...compact(person),
    firstName: person.firstName || null,
    lastName: person.lastName || null,
    middleName: person.middleName || null,
    nickname: person.nickname || null,
    jobTitle: person.jobTitle || null,
    department: person.department || null,
    addresses: person.addresses,
    urls: person.urls,
    ...(person.birthday && { birthday: person.birthday }),
    note: person.note || null,
  });

  // Missing names go to the end.
  const compareText = (a, b) => (a && b ? a.localeCompare(b, 'en', { sensitivity: 'base' }) : Number(!a) - Number(!b));
  const byName = (a, b) => compareText(a.lastName, b.lastName) || compareText(a.firstName, b.firstName)
    || compareText(a.organization, b.organization) || compareText(a.id, b.id);

  function matches(query) {
    const contains = matcher(query.trim());
    const isPhone = /^[+\d\s().-]+$/.test(query);
    const digits = digitsOf(query);
    return (person) => [
      person.name, person.firstName, person.middleName, person.lastName, person.nickname, person.organization,
      [person.firstName, person.middleName, person.lastName].filter(Boolean).join(' '),
      ...person.emails.map((email) => email.value),
    ].some(contains) || (isPhone && digits !== '' && person.phones.some((phone) => (
      digitsOf(phone.value).includes(digits) || (digits.length >= 10 && handleKey(phone.value) === handleKey(query)))));
  }

  async function listContacts(args = {}) {
    const page = pageArgs(args);
    let people = await readPeople();
    if (args.query !== undefined) people = people.filter(matches(requireText(args.query, 'query')));
    return pageOfAll(people.sort(byName).map(args.full ? full : compact), page);
  }

  async function getContact(id) {
    const person = (await readPeople()).find((candidate) => candidate.id === id);
    if (!person) throw new AppleError('not_found', 'There is no contact with this id on this Mac.');
    return full(person);
  }

  // The name of a contact for one phone number or address, for the lists and for the approval page.
  // A name is given only when the person is certain: the same full number, or the same address. A bot acts
  // on the names that it reads, so a contact's number without a certain country gives no name to a full number.
  async function nameIndex() {
    const exact = new Map();
    for (const person of await readPeople()) {
      for (const { value } of [...person.phones, ...person.emails]) {
        if (!exact.has(exactPerson(value, region))) exact.set(exactPerson(value, region), person.name);
      }
    }
    return { lookupExact: (handle) => exact.get(exactPerson(handle, region)) ?? null };
  }

  async function findPeople(text) {
    const contains = matcher(requireText(text, 'text').trim());
    return (await readPeople())
      .filter((person) => [person.name, person.nickname, person.organization].some(contains))
      .sort(byName)
      .slice(0, 20)
      .map((person) => ({ name: person.name, handles: [...person.phones, ...person.emails].map((item) => item.value) }));
  }

  const probe = async () => Promise.all((await openStores()).map((store) => store.all('SELECT Z_PK FROM ZABCDRECORD LIMIT 1')));

  return { listContacts, getContact, nameIndex, findPeople, probe };
}
