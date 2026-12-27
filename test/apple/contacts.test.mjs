import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { code, setup } from './helpers.mjs';

const { apple } = setup(after);
const names = (result) => result.data.map((row) => row.name);

test('contacts: one row for each person, groups left out, ordered by name', async () => {
  const result = await apple.listContacts();
  assert.deepEqual(names(result), ['Alex Example', "Sam O'Sample", 'Kim', 'Example Bike Shop']);
  assert.equal(result.total, 4);
  assert.deepEqual(result.data[0], {
    id: 'ALEX-0001:ABPerson', name: 'Alex Example', organization: null,
    // The mobile number is in both address books; the home number only in one.
    phones: [{ label: 'mobile', value: '(555) 010-0001' }, { label: 'home', value: '+15550100011' }],
    emails: [{ label: 'work', value: 'Alex@example.com' }],
    hasNote: true,
  });
  assert.equal(result.data[1].phones[0].label, 'Boat phone');
  assert.deepEqual((await apple.listContacts({ limit: 1, offset: 1 })).nextOffset, 2);
});

test('contacts: search by name, nickname, company, email and phone', async () => {
  const expected = {
    "o's": "Sam O'Sample", LEX: 'Alex Example', 'alex example': 'Alex Example', bike: 'Example Bike Shop',
    'kim@': 'Kim', '+1 (555) 010-0004': 'Example Bike Shop', '0100002': "Sam O'Sample",
  };
  for (const [query, name] of Object.entries(expected)) assert.deepEqual(names(await apple.listContacts({ query })), [name], query);
  assert.deepEqual(names(await apple.listContacts({ query: '%' })), []);
});

test('contacts: full details', async () => {
  const alex = await apple.getContact('ALEX-0001:ABPerson');
  assert.deepEqual([alex.firstName, alex.middleName, alex.lastName, alex.nickname, alex.jobTitle, alex.department], ['Alex', 'Quinn', 'Example', 'Lex', 'Baker', 'Bread']);
  assert.deepEqual(alex.addresses, [{ label: 'home', street: '1 Test Street', city: 'Sampletown', state: 'CA', postalCode: '90000', country: 'United States' }]);
  assert.deepEqual(alex.urls, [{ label: 'homepage', value: 'https://example.com' }]);
  assert.equal(alex.birthday, '--03-05');
  assert.equal(alex.note, 'Likes rye bread');
  const { data } = await apple.listContacts({ full: true });
  assert.equal(data[1].birthday, '1990-07-01');
  assert.equal('birthday' in data[2], false); // Stored at an unclear time of day.
  await assert.rejects(apple.getContact('nobody'), code('not_found'));
});

test('contacts: names for message handles, and handles for names', async () => {
  const index = await apple.nameIndex();
  assert.equal(index.lookupExact('+15550100001'), 'Alex Example');
  assert.equal(index.lookupExact('KIM@example.com'), 'Kim');
  assert.equal(index.lookupExact('+15550100003'), null);
  assert.deepEqual(await apple.findPeople('lex'), [{ name: 'Alex Example', handles: ['(555) 010-0001', '+15550100011', 'Alex@example.com'] }]);
  assert.deepEqual((await apple.findPeople('example')).map((person) => person.name), ['Alex Example', 'Example Bike Shop']);
});

test('the exact name lookup never joins two numbers that only end the same', async () => {
  const index = await apple.nameIndex();
  assert.equal(index.lookupExact('+15550100001'), 'Alex Example'); // stored as "(555) 010-0001": North American form
  assert.equal(index.lookupExact('+1 (555) 010-0011'), 'Alex Example');
  assert.equal(index.lookupExact('alex@EXAMPLE.com'), 'Alex Example');
  assert.equal(index.lookupExact('+445550100001'), null); // same last 10 digits, another country
  assert.equal(index.lookupExact('555 010 0011'), 'Alex Example');
});
