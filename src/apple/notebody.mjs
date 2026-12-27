// Reads the plain text of a note from `ZICNOTEDATA.ZDATA`: gzip around a
// protobuf message. The text is at field 2 > field 3 > field 2.
import { gunzipSync } from 'node:zlib';

export function decodeNoteBody(blob) {
  try {
    const text = [2, 3, 2].reduce(field, gunzipSync(blob, { maxOutputLength: 64 * 1024 * 1024 }));
    return text ? text.toString('utf8').replaceAll('\uFFFC', '') : null;
  } catch {
    return null; // Not gzip, or not the layout that we know.
  }
}

// The first length-delimited field with this number, or null.
function field(message, wanted) {
  if (!message) return null;
  let at = 0;
  const varint = () => {
    let value = 0;
    let scale = 1; // Multiplication, because bit shifts stop at 32 bits.
    for (;;) {
      if (at >= message.length) throw new RangeError('protobuf ends early');
      const byte = message[at++];
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 128;
    }
  };
  while (at < message.length) {
    const key = varint();
    const number = Math.floor(key / 8);
    const type = key % 8;
    if (type === 0) varint();
    else if (type === 1) at += 8;
    else if (type === 5) at += 4;
    else if (type === 2) {
      const length = varint();
      if (at + length > message.length) throw new RangeError('protobuf ends early');
      if (number === wanted) return message.subarray(at, at + length);
      at += length;
    } else throw new RangeError('unknown protobuf field type');
  }
  return null;
}
