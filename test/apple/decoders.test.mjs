import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { literal } from '../../src/apple/db.mjs';
import { decodeNoteBody } from '../../src/apple/notebody.mjs';
import { decodeAttributedBody } from '../../src/apple/typedstream.mjs';
import { handleKey } from '../../src/apple/util.mjs';
import { noteBody, typedstream } from '../fixtures/build.mjs';
import { code } from './helpers.mjs';

test('attributedBody: short, emoji, long and very long texts', () => {
  const texts = ['Hello', '', 'a + b = c', 'Party 🎉👩‍👩‍👧 été', 'x'.repeat(127), 'y'.repeat(128), 'é🎉'.repeat(200), 'z'.repeat(70_000)];
  for (const text of texts) {
    assert.equal(decodeAttributedBody(typedstream(text)), text);
    assert.equal(decodeAttributedBody(typedstream(text, { mutable: true })), text);
  }
});

test('attributedBody: attachment marks go away, unknown data gives null', () => {
  assert.equal(decodeAttributedBody(typedstream('\uFFFCLook at this')), 'Look at this');
  assert.equal(decodeAttributedBody(Buffer.from('something else')), null);
  assert.equal(decodeAttributedBody(null), null);
  const whole = typedstream('This text is cut off');
  assert.equal(decodeAttributedBody(whole.subarray(0, whole.indexOf('cut'))), null);
});

test('note body: text comes out, unknown data gives null', () => {
  for (const text of ['Hello', 'Emoji 🍞\nline two', 'long '.repeat(50_000)]) assert.equal(decodeNoteBody(noteBody(text)), text);
  assert.equal(decodeNoteBody(Buffer.from('not gzip')), null);
  assert.equal(decodeNoteBody(gzipSync(Buffer.from([0x12, 0x50, 0x01]))), null);
});

test('literal: quotes are doubled, unsafe values are refused', () => {
  assert.equal(literal("it's"), "'it''s'");
  assert.equal(literal(-5), '-5');
  for (const value of ['a\0b', 1.5, NaN, 2 ** 60, null, undefined, {}]) assert.throws(() => literal(value), code('invalid_arguments'));
});

test('handleKey: one key for each way to write a number', () => {
  for (const number of ['+15550100001', '(555) 010-0001', '555.010.0001', '1 555 010 0001']) assert.equal(handleKey(number), '5550100001');
  assert.equal(handleKey('Kim@Example.com'), 'kim@example.com');
  assert.equal(handleKey('MYBANK2'), 'mybank2');
  assert.equal(handleKey('12345'), '12345');
});
