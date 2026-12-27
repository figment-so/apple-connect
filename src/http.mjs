// The local web server. It listens only on this Mac (127.0.0.1); the relay or a tunnel brings the internet to it.
import http from 'node:http';

const MAX_BODY = 1024 * 1024;

// `behindCloudflare`: Cloudflare's trial tunnel names the caller in a header. In every other mode
// anyone could write that header, so only the address of the connection counts.
export function startHttp({ handle, port = 0, host = '127.0.0.1', behindCloudflare = false }) {
  const server = http.createServer((incoming, outgoing) => {
    const chunks = [];
    let size = 0;
    incoming.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        outgoing.writeHead(413, { 'content-type': 'application/json', connection: 'close' }).end('{"error":"too_large"}');
        incoming.destroy();
        return;
      }
      chunks.push(chunk);
    });
    incoming.on('end', async () => {
      const headers = Object.fromEntries(Object.entries(incoming.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value]));
      const remoteIp = (behindCloudflare && headers['cf-connecting-ip']) || incoming.socket.remoteAddress;
      const response = await handle({ method: incoming.method, path: incoming.url, headers, body: Buffer.concat(chunks), remoteIp, via: 'local' });
      const grouped = {};
      for (const [name, value] of response.headers ?? []) (grouped[name] ??= []).push(value);
      outgoing.writeHead(response.status, grouped).end(response.body ?? '');
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ server, port: server.address().port, close: () => new Promise((done) => server.close(done)) }));
  });
}
