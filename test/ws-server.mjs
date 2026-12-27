// A tiny WebSocket server for tests, with plain HTTP requests beside it.
import http from 'node:http';
import { createHash } from 'node:crypto';

export function frame(opcode, payload, { fin = true } = {}) {
  const data = Buffer.from(payload);
  let header;
  if (data.length < 126) {
    header = Buffer.from([0, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.from([0, 126, 0, 0]);
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([header, data]);
}

export const closePayload = (code, reason = '') => Buffer.concat([Buffer.from([code >> 8, code & 255]), Buffer.from(reason)]);

// One accepted connection. `next()` waits for the next client frame; pings of the relay
// client are answered here when autoPong is on.
class Peer {
  constructor(request, socket, autoPong) {
    Object.assign(this, { request, socket, autoPong, frames: [], waiting: [], buffer: Buffer.alloc(0) });
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (let f = this.parse(); f; f = this.parse()) {
        if (this.autoPong && f.opcode === 1 && f.text === 'ping') {
          this.text('pong');
        } else if (this.waiting.length > 0) {
          this.waiting.shift()(f);
        } else {
          this.frames.push(f);
        }
      }
    });
  }

  parse() {
    const b = this.buffer;
    if (b.length < 2) return null;
    const short = b[1] & 127;
    let at = { 126: 4, 127: 10 }[short] ?? 2;
    if (b.length < at + 4) return null;
    const length = short === 126 ? b.readUInt16BE(2) : short === 127 ? Number(b.readBigUInt64BE(2)) : short;
    const mask = b.subarray(at, at + 4);
    at += 4;
    if (b.length < at + length) return null;
    const payload = Buffer.from(b.subarray(at, at + length)).map((byte, i) => byte ^ mask[i % 4]);
    this.buffer = b.subarray(at + length);
    return { opcode: b[0] & 15, masked: (b[1] & 128) !== 0, short, payload, text: payload.toString() };
  }

  next() {
    if (this.frames.length > 0) return Promise.resolve(this.frames.shift());
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  raw(bytes) { this.socket.write(bytes); }
  text(text) { this.raw(frame(1, text)); }
  close(code, reason) { this.raw(frame(8, closePayload(code, reason))); }
}

export async function startServer(t, { onRequest = (req, res) => res.writeHead(404).end(), refuse, badAccept, autoPong = true, greeting } = {}) {
  const peers = [];
  const waiting = [];
  const sockets = new Set();
  const server = http.createServer(onRequest);
  server.on('connection', (socket) => sockets.add(socket));
  server.on('upgrade', (request, socket) => {
    server.attempts += 1;
    if (refuse) return socket.end(`HTTP/1.1 ${refuse} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    const protocol = request.headers['sec-websocket-protocol']?.split(',')[0];
    const head = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Accept: ${badAccept ? 'wrong' : accept}\r\n`
      + `${protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : ''}\r\n`;
    // A greeting travels in the same packet as the handshake.
    socket.write(greeting ? Buffer.concat([Buffer.from(head), frame(1, greeting)]) : head);
    const peer = new Peer(request, socket, autoPong);
    if (waiting.length > 0) waiting.shift()(peer);
    else peers.push(peer);
  });
  server.attempts = 0;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const { port } = server.address();
  return {
    ws: `ws://127.0.0.1:${port}`,
    http: `http://127.0.0.1:${port}`,
    attempts: () => server.attempts,
    peer: () => (peers.length > 0 ? Promise.resolve(peers.shift()) : new Promise((resolve) => waiting.push(resolve))),
  };
}
