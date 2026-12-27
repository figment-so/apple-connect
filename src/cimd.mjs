// Client ID Metadata Documents: a newer assistant names itself with an https address.
// The Mac fetches that small JSON file to learn the assistant's name and return addresses.
// The fetch leaves from a home network, so it may go only to public internet addresses.
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';

const blocked = new net.BlockList();
for (const [prefix, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) blocked.addSubnet(prefix, bits, 'ipv4');
for (const [prefix, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32]]) blocked.addSubnet(prefix, bits, 'ipv6');

export function isPublicAddress(address) {
  if (net.isIPv4(address)) return !blocked.check(address, 'ipv4');
  if (!net.isIPv6(address)) return false;
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPublicAddress(mapped[1]);
  return !blocked.check(address, 'ipv6');
}

// A client id of this kind is an https address with a path, and nothing hidden in it.
export function isClientDocumentUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.pathname.length > 1 && !url.username && !url.password && !url.hash && url.href === value;
  } catch { return false; }
}

const LATE = 'The assistant address did not answer in time.';

export async function fetchClientDocument(clientId, { timeoutMs = 5000, maxBytes = 64 * 1024 } = {}) {
  const deadline = Date.now() + timeoutMs; // for everything together, not for each silence
  const url = new URL(clientId);
  let timer;
  const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(LATE)), timeoutMs); });
  const addresses = await Promise.race([dns.lookup(url.hostname, { all: true }), late]).finally(() => clearTimeout(timer));
  if (!addresses.length || !addresses.every((entry) => isPublicAddress(entry.address))) {
    throw new Error('The assistant address is not a public internet address.');
  }
  const pinned = addresses[0]; // connect to the address we checked, not to a second DNS answer
  const text = await new Promise((resolve, reject) => {
    const stop = (message) => { clearTimeout(timer); reject(new Error(message)); request.destroy(); };
    const request = https.get({
      host: url.hostname, port: url.port || 443, path: url.pathname + url.search, servername: url.hostname,
      headers: { accept: 'application/json', 'user-agent': 'apple-connect (self-hosted)' },
      lookup: (_host, options, done) => (options.all ? done(null, [pinned]) : done(null, pinned.address, pinned.family)),
    }, (response) => {
      if (response.statusCode !== 200) { stop(`The assistant address answered ${response.statusCode}.`); return; }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { stop('The assistant document is too large.'); return; }
        chunks.push(chunk);
      });
      response.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')); });
      response.on('error', () => stop('The assistant address stopped in the middle.'));
      response.on('aborted', () => stop('The assistant address stopped in the middle.'));
    });
    request.on('error', (error) => stop(error.message));
    timer = setTimeout(stop, Math.max(1, deadline - Date.now()), LATE);
  });
  const document = JSON.parse(text);
  if (document?.client_id !== clientId) throw new Error('The assistant document names another client id.');
  return document;
}
