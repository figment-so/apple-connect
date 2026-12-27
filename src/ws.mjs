// A minimal WebSocket client (RFC 6455) on Node's own http and crypto modules.
// Text messages only, no extensions. Node 18 has no built-in WebSocket client.

import http from 'node:http';
import https from 'node:https';
import { createHash, randomBytes } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 8 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 2_000;
const OP = { CONTINUE: 0, TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 };

/**
 * Opens a WebSocket.
 *
 * - The connection never opens: `onError(err)` once, no `onClose`. When the server
 *   answered with a normal HTTP response, `err.status` is its status code.
 * - The connection opened: `onClose(code, reason)` once, always last. Code 1006 means that
 *   the connection broke without a close frame. A fault also calls `onError(err)` before it.
 * - `close()` before the connection opens: no callback.
 *
 * @param {string} url ws:// or wss://
 * @returns {{ send(text: string): boolean, ping(): boolean, close(code?: number, reason?: string): void }}
 *   `send` and `ping` return false when the connection is not open.
 */
export function connect(url, {
  protocols = [], headers = {}, onOpen = () => {}, onMessage = () => {}, onClose = () => {}, onError = () => {},
} = {}) {
  const target = new URL(url);
  if (target.protocol !== 'ws:' && target.protocol !== 'wss:') throw new TypeError('The URL must be ws:// or wss://');
  const secure = target.protocol === 'wss:';
  target.protocol = secure ? 'https:' : 'http:';

  let state = 'connecting'; // connecting -> open -> closing -> closed
  let socket;
  let closeTimer;

  // ---- handshake

  const key = randomBytes(16).toString('base64');
  const request = (secure ? https : http).request(target, {
    agent: false,
    ...(secure && { ALPNProtocols: ['http/1.1'] }), // WebSocket over HTTP/2 is another protocol
    headers: {
      ...headers,
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
      ...(protocols.length > 0 && { 'Sec-WebSocket-Protocol': protocols.join(', ') }),
    },
  });
  const handshakeTimer = setTimeout(() => failHandshake(new Error('The WebSocket handshake timed out')), HANDSHAKE_TIMEOUT_MS);

  function failHandshake(err) {
    if (state !== 'connecting') return;
    state = 'closed';
    clearTimeout(handshakeTimer);
    request.destroy();
    onError(err);
  }

  request.on('error', failHandshake);
  request.on('response', (response) => {
    response.resume();
    failHandshake(Object.assign(new Error(`The server refused the WebSocket (HTTP ${response.statusCode})`), {
      status: response.statusCode,
    }));
  });
  request.on('upgrade', (response, upgraded, head) => {
    if (state !== 'connecting') return upgraded.destroy();
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    const protocol = response.headers['sec-websocket-protocol'];
    let problem;
    if (response.headers.upgrade?.toLowerCase() !== 'websocket') problem = 'wrong Upgrade header';
    else if (response.headers['sec-websocket-accept'] !== accept) problem = 'wrong Sec-WebSocket-Accept';
    else if (protocol !== undefined && !protocols.includes(protocol)) problem = 'a subprotocol that was not offered';
    else if (response.headers['sec-websocket-extensions']) problem = 'an extension that was not offered';
    if (problem) {
      upgraded.on('error', () => {});
      upgraded.destroy();
      return failHandshake(new Error(`Bad WebSocket handshake: ${problem}`));
    }

    clearTimeout(handshakeTimer);
    state = 'open';
    socket = upgraded;
    socket.setNoDelay(true);
    let fault;
    socket.on('error', (err) => { fault = err; });
    socket.on('end', () => socket.destroy());
    socket.on('close', () => finish(1006, '', fault));
    onOpen();
    socket.on('data', receive);
    if (head.length > 0) receive(head);
  });
  request.end();

  // ---- sending

  // Client frames must be masked (RFC 6455, 5.3).
  function sendFrame(opcode, payload) {
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | length]);
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode;
    const mask = randomBytes(4);
    const masked = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) masked[i] = payload[i] ^ mask[i & 3];
    socket.write(Buffer.concat([header, mask, masked]));
  }

  // ---- receiving

  let chunks = []; // received bytes that are not parsed yet
  let buffered = 0;
  let needed = 2; // do not try to parse before this many bytes are here
  let parts = null; // payloads of the fragmented message in progress
  let partsSize = 0;

  function receive(chunk) {
    if (state === 'closed') return;
    chunks.push(chunk);
    buffered += chunk.length;
    if (buffered < needed) return;
    let data = chunks.length === 1 ? chunk : Buffer.concat(chunks);
    needed = 2;
    while (state !== 'closed' && data.length >= needed) {
      const frame = parseFrame(data);
      if (frame.error) return fail(...frame.error);
      if (frame.needed) {
        needed = frame.needed;
      } else {
        data = data.subarray(frame.size);
        needed = 2;
        handleFrame(frame);
      }
    }
    chunks = data.length > 0 ? [data] : [];
    buffered = data.length;
  }

  function handleFrame({ fin, opcode, payload }) {
    if (opcode === OP.PING) {
      if (state === 'open') sendFrame(OP.PONG, payload);
    } else if (opcode === OP.CLOSE) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005; // 1005: no code given
      if (state === 'open') sendFrame(OP.CLOSE, payload.subarray(0, 2));
      finish(code, payload.subarray(2).toString());
    } else if (opcode !== OP.PONG) {
      if (opcode === OP.BINARY) return fail(1003, 'only text messages are supported');
      if ((opcode === OP.CONTINUE) !== (parts !== null)) return fail(1002, 'unexpected fragment');
      parts ??= [];
      parts.push(payload);
      partsSize += payload.length;
      if (partsSize > MAX_MESSAGE) return fail(1009, 'message too big');
      if (!fin) return;
      const message = Buffer.concat(parts);
      parts = null;
      partsSize = 0;
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(message);
      } catch {
        return fail(1007, 'invalid UTF-8');
      }
      if (state === 'open') onMessage(text);
    }
  }

  // ---- closing

  function close(code = 1000, reason = '') {
    if (state === 'connecting') {
      state = 'closed';
      clearTimeout(handshakeTimer);
      request.destroy();
    } else if (state === 'open') {
      state = 'closing';
      const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
      payload.writeUInt16BE(code, 0);
      payload.write(reason, 2);
      sendFrame(OP.CLOSE, payload);
      // Wait for the server's close frame, but not forever: the network can be gone.
      closeTimer = setTimeout(() => finish(1006, ''), CLOSE_TIMEOUT_MS);
    }
  }

  // The server broke the protocol: tell it, then drop the connection.
  function fail(code, message) {
    const reason = Buffer.from(message);
    if (state === 'open') sendFrame(OP.CLOSE, Buffer.concat([Buffer.from([code >> 8, code & 255]), reason]));
    finish(code, message, new Error(`WebSocket protocol error: ${message}`));
  }

  function finish(code, reason, err) {
    if (state === 'closed') return;
    state = 'closed';
    clearTimeout(closeTimer);
    socket.end(); // sends what is still in the buffer
    setTimeout(() => socket.destroy(), 1_000).unref();
    if (err) onError(err);
    onClose(code, reason);
  }

  return {
    send(text) {
      if (state !== 'open') return false;
      sendFrame(OP.TEXT, Buffer.from(text));
      return true;
    },
    ping() {
      if (state !== 'open') return false;
      sendFrame(OP.PING, Buffer.alloc(0));
      return true;
    },
    close,
  };
}

// Returns { fin, opcode, payload, size }, or { needed } when more bytes must arrive first,
// or { error: [closeCode, message] }.
function parseFrame(data) {
  const fin = (data[0] & 0x80) !== 0;
  const opcode = data[0] & 0x0f;
  if (data[0] & 0x70) return { error: [1002, 'reserved bits are set'] };
  if (data[1] & 0x80) return { error: [1002, 'server frames must not be masked'] };
  if (!Object.values(OP).includes(opcode)) return { error: [1002, 'unknown opcode'] };

  let length = data[1] & 0x7f;
  let start = 2;
  if (opcode >= 8 && (!fin || length > 125)) return { error: [1002, 'bad control frame'] };
  if (length === 126) {
    start = 4;
    if (data.length < start) return { needed: start };
    length = data.readUInt16BE(2);
  } else if (length === 127) {
    start = 10;
    if (data.length < start) return { needed: start };
    length = Number(data.readBigUInt64BE(2));
  }
  if (length > MAX_MESSAGE) return { error: [1009, 'message too big'] };
  const size = start + length;
  if (data.length < size) return { needed: size };
  return { fin, opcode, payload: data.subarray(start, size), size };
}
