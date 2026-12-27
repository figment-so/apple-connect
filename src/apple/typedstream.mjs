// Reads the plain text from `message.attributedBody`. The blob is an
// NSAttributedString written by NSArchiver ("typedstream"). The text is the
// first string object in it:
//
//   ... NSString <class info> '+' <length> <UTF-8 bytes> ...
//
// Length: one byte, or 0x81 + 2 bytes, or 0x82 + 4 bytes (little-endian).

export function decodeAttributedBody(blob) {
  if (!blob) return null;
  const starts = ['NSString', 'NSMutableString'].map((name) => blob.indexOf(name)).filter((at) => at >= 0);
  if (starts.length === 0) return null;
  let at = blob.indexOf(0x2b, Math.min(...starts));
  if (at < 0 || at + 1 >= blob.length) return null;
  at += 1;

  let length = blob[at];
  at += 1;
  if (length === 0x81) {
    if (at + 2 > blob.length) return null;
    length = blob.readUInt16LE(at);
    at += 2;
  } else if (length === 0x82) {
    if (at + 4 > blob.length) return null;
    length = blob.readUInt32LE(at);
    at += 4;
  }
  if (at + length > blob.length) return null;
  return stripPlaceholders(blob.toString('utf8', at, at + length));
}

// U+FFFC marks the place of an attachment in the text.
export const stripPlaceholders = (text) => text.replaceAll('\uFFFC', '');
