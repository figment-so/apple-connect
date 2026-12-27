// Apple Connect relay: a Cloudflare Worker and one Durable Object, in your own account.
//
//   AI assistant --https--> Worker --> Durable Object ==WebSocket==> your Mac
//
// The Mac opens the WebSocket, so your home network needs no open port. Each public
// request becomes one message to the Mac. The Mac's answer becomes the response.
//
// What to know when you review this file:
// - It sees every request and response in clear text.
// - It stores nothing and logs nothing. Requests in flight are in memory only.
// - It does not decide who may use the Mac. The server on the Mac does that.
// - RELAY_SECRET proves that the WebSocket comes from the Mac. Callers never need it.

const PROTOCOL = 'apple-connect.v1';
const MAX_BODY = 1024 * 1024; // 1 MiB, each way
const ANSWER_TIMEOUT_MS = 60_000;
// The Mac pings every 30 s. A Mac that sleeps or loses power cannot close its socket,
// so after this much silence the relay reports it as offline.
const MAC_SILENT_MS = 90_000;
const CLOSE_REPLACED = 4001;

// Headers that belong to one network hop and must not be forwarded (RFC 9110, 7.6.1).
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

// ---------------------------------------------------------------- Worker

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (pathname === '/__relay/connect') {
      if (!env.RELAY_SECRET) return json(503, { error: 'relay_not_configured' });
      if (!(await sameSecret(offeredSecret(request), env.RELAY_SECRET))) {
        return json(401, { error: 'unauthorized' });
      }
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return json(426, { error: 'websocket_required' });
      }
    } else if (pathname.startsWith('/__relay/') && pathname !== '/__relay/health') {
      return json(404, { error: 'not_found' });
    }

    // Always the same name, so there is exactly one Durable Object. Only this Worker
    // can reach it: a connect request that arrives there has passed the check above.
    return env.MAC_RELAY.get(env.MAC_RELAY.idFromName('mac')).fetch(request);
  },
};

// ---------------------------------------------------------------- Durable Object

export class MacRelay {
  constructor(ctx) {
    this.ctx = ctx;
    this.pending = new Map(); // request id -> { ws, resolve }
    // Cloudflare answers these pings itself and does not wake the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/__relay/connect') return this.connectMac();
    if (pathname === '/__relay/health') {
      return json(200, { ok: true, mac: this.macSocket() ? 'online' : 'offline' });
    }
    return this.forward(request);
  }

  // The Mac connects. The newest connection wins, so there is never more than one Mac.
  connectMac() {
    for (const old of this.ctx.getWebSockets('mac')) {
      this.failPending(old);
      closeQuietly(old, CLOSE_REPLACED, 'replaced');
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, ['mac']);
    server.serializeAttachment({ connectedAt: Date.now() }); // survives hibernation
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { 'sec-websocket-protocol': PROTOCOL },
    });
  }

  // After hibernation the object starts again, and getWebSockets() still has the socket.
  macSocket() {
    return this.ctx.getWebSockets('mac').find((ws) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      const connectedAt = ws.deserializeAttachment()?.connectedAt ?? 0;
      const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      return Date.now() - Math.max(connectedAt, lastPing) < MAC_SILENT_MS;
    });
  }

  async forward(request) {
    if (!this.macSocket()) return macOffline(request);

    const body = await readBody(request);
    if (body === null) return json(413, { error: 'body_too_large' });

    const ws = this.macSocket(); // it can change while the body arrives
    if (!ws) return macOffline(request);

    const url = new URL(request.url);
    const id = crypto.randomUUID();
    let timer;
    const answer = await new Promise((resolve) => {
      this.pending.set(id, { ws, resolve });
      timer = setTimeout(() => resolve({ error: 'mac_timeout', status: 504 }), ANSWER_TIMEOUT_MS);
      try {
        ws.send(JSON.stringify({
          t: 'req',
          id,
          method: request.method,
          path: url.pathname + url.search,
          headers: headersForMac(request.headers, url),
          body: toBase64(body),
        }));
      } catch {
        resolve({ error: 'mac_disconnected', status: 502 });
      }
    });
    clearTimeout(timer);
    this.pending.delete(id);

    return answer.frame ? toResponse(answer.frame) : json(answer.status, { error: answer.error });
  }

  webSocketMessage(ws, message) {
    let frame;
    try {
      frame = JSON.parse(message);
    } catch {
      return;
    }
    if (frame?.t !== 'res') return;
    const waiting = this.pending.get(frame.id);
    if (waiting?.ws === ws) waiting.resolve({ frame });
  }

  webSocketClose(ws, code, reason) {
    this.failPending(ws);
    // These codes are reserved and may not be sent.
    if ([1004, 1005, 1006, 1015].includes(code)) closeQuietly(ws);
    else closeQuietly(ws, code, reason);
  }

  webSocketError(ws) {
    this.failPending(ws);
  }

  // The Mac may have done the work already, so this is not the same as "mac_offline".
  failPending(ws) {
    for (const waiting of this.pending.values()) {
      if (waiting.ws === ws) waiting.resolve({ error: 'mac_disconnected', status: 502 });
    }
  }
}

// ---------------------------------------------------------------- the Mac's secret

// `Sec-WebSocket-Protocol: apple-connect.v1, key.<secret>` or `Authorization: Bearer <secret>`.
function offeredSecret(request) {
  const offered = (request.headers.get('sec-websocket-protocol') ?? '').split(',').map((p) => p.trim());
  const key = offered.includes(PROTOCOL) && offered.find((p) => p.startsWith('key.'));
  if (key) return key.slice(4);
  return /^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
}

// Compares hashes, which always have the same length, in constant time.
async function sameSecret(offered, expected) {
  const hash = (text) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return crypto.subtle.timingSafeEqual(await hash(offered), await hash(expected));
}

// ---------------------------------------------------------------- request to the Mac

function headersForMac(incoming, url) {
  const perHop = connectionHeaders(incoming.get('connection'));
  const headers = {};
  for (const [name, value] of incoming) {
    if (HOP_BY_HOP.has(name) || perHop.has(name)) continue;
    // A caller must not be able to claim another address or host.
    if (/^(x-forwarded-.*|cf-.*|x-real-ip|true-client-ip|forwarded)$/.test(name)) continue;
    headers[name] = value;
  }
  headers['x-forwarded-host'] = url.host;
  headers['x-forwarded-proto'] = 'https';
  // Cloudflare's edge sets CF-Connecting-IP and overwrites a value from the caller.
  headers['x-real-ip'] = incoming.get('cf-connecting-ip') ?? '';
  return headers;
}

// Returns the bytes, or null when there are more than MAX_BODY. A body that is only a little
// too big is read to its end and thrown away: some callers miss the 413 when the relay
// answers in the middle of their upload.
async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > 4 * MAX_BODY) return null;
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  if (size > MAX_BODY) return null;
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

// ---------------------------------------------------------------- response to the caller

function toResponse({ status, headers: pairs, body }) {
  try {
    const bytes = fromBase64(body ?? '');
    if (bytes.byteLength > MAX_BODY) return json(502, { error: 'response_too_large' });

    const perHop = connectionHeaders(pairs.find(([name]) => name.toLowerCase() === 'connection')?.[1]);
    const headers = new Headers();
    for (const [name, value] of pairs) {
      const lower = name.toLowerCase();
      // content-length: the runtime sets it from the real body.
      if (HOP_BY_HOP.has(lower) || perHop.has(lower) || lower === 'content-length') continue;
      headers.append(name, value); // append keeps several set-cookie headers apart
    }
    if (!headers.has('cache-control')) headers.set('cache-control', 'no-store');
    headers.set('x-robots-tag', 'noindex');

    const noBody = [204, 205, 304].includes(status);
    // "manual": if the Mac compressed the body, pass the bytes on as they are.
    return new Response(noBody ? null : bytes, { status, headers, encodeBody: 'manual' });
  } catch {
    return json(502, { error: 'bad_mac_response' });
  }
}

function macOffline(request) {
  const message = 'The Mac is not connected. Start Apple Connect on the Mac.';
  const headers = { 'retry-after': '15' };
  if (!prefersHtml(request.headers.get('accept') ?? '')) {
    return json(503, { error: 'mac_offline', message }, headers);
  }
  const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>Mac offline</title>
<body style="font:16px system-ui;margin:20vh auto;max-width:28em;padding:0 1em"><p>${message}</p></body></html>`;
  return reply(503, page, 'text/html; charset=utf-8', headers);
}

function prefersHtml(accept) {
  const html = accept.indexOf('text/html');
  const other = accept.indexOf('application/json');
  return html !== -1 && (other === -1 || html < other);
}

function json(status, data, headers) {
  return reply(status, JSON.stringify(data), 'application/json', headers);
}

function reply(status, body, type, headers = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': type, 'cache-control': 'no-store', 'x-robots-tag': 'noindex', ...headers },
  });
}

// ---------------------------------------------------------------- small helpers

// `Connection: close, x-foo` names more headers that belong to this hop only.
function connectionHeaders(value) {
  return new Set((value ?? '').toLowerCase().split(',').map((name) => name.trim()));
}

function closeQuietly(ws, code, reason) {
  try {
    if (code === undefined) ws.close();
    else ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}
