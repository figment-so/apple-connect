// Keeps one outbound WebSocket to the relay (relay/src/index.js) and answers the
// requests that come through it. The Mac needs no open port.

import { connect } from './ws.mjs';

const PROTOCOL = 'apple-connect.v1';
const MAX_BODY = 1024 * 1024; // the relay's limit, each way
const CLOSE_REPLACED = 4001;

/**
 * @param {object} options
 * @param {string} options.url public base address of the relay (https://, or http:// for local tests)
 * @param {string} options.secret RELAY_SECRET of the relay: letters, digits, "-", "_", ".", "~"
 * @param {(request: { method: string, path: string, headers: Record<string, string>, body: Buffer,
 *   remoteIp: string, via: 'relay' }) => any} options.handle returns (or resolves to)
 *   { status, headers, body }; headers is an object or an array of [name, value] pairs
 * @param {(line: string) => void} [options.log] never gets secrets, paths or bodies
 * @param {(state: 'connecting'|'online'|'offline'|'unauthorized'|'replaced') => void} [options.onState]
 *   'unauthorized' (wrong secret) and 'replaced' (another Mac took over) are final: no more retries
 * @param {number} [options.pingMs] keep it under 90 s, or the relay reports the Mac as offline
 * @param {number} [options.staleMs] reconnect after this much silence
 * @param {number[]} [options.backoffMs] waits between attempts; the last one repeats
 * @param {number} [options.stableMs] a connection this old resets the waits
 * @returns {{ stop(): void }}
 */
export function startRelayClient({ url, secret, handle, log = () => {}, ...options }) {
  if (!/^https?:\/\//i.test(url)) throw new TypeError('The relay URL must start with https://');
  if (!/^[\w.~-]+$/.test(secret)) throw new TypeError('The relay secret has characters that a header cannot carry');
  return keepConnected({
    ...options,
    endpoint: `${url.replace(/^http/i, 'ws').replace(/\/+$/, '')}/__relay/connect`,
    protocols: [PROTOCOL, `key.${secret}`],
    log,
    onText: answer,
  });

  async function answer(socket, text) {
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (frame?.t !== 'req') return;

    let response;
    try {
      const { method, path, headers } = frame;
      response = normalize(await handle({
        method, path, headers,
        body: Buffer.from(frame.body ?? '', 'base64'),
        remoteIp: headers['x-real-ip'] ?? '',
        via: 'relay',
      }));
    } catch (err) {
      // The caller gets no detail. The type alone helps to find the fault on the Mac.
      log(`relay: a request failed (${err?.name ?? 'Error'})`);
      response = errorResponse(500, 'internal_error');
    }
    socket.send(JSON.stringify({
      t: 'res', id: frame.id, status: response.status, headers: response.headers, body: response.body.toString('base64'),
    }));
  }
}

// One outbound WebSocket that stays open: it pings, notices a dead connection, and connects again.
export function keepConnected({
  endpoint, protocols, onOpen = () => {}, onText, finalCodes = {}, log = () => {}, onState = () => {},
  pingMs = 30_000, staleMs = 75_000, backoffMs = [1_000, 2_000, 5_000, 10_000, 30_000], stableMs = 60_000,
}) {
  const final = { [CLOSE_REPLACED]: 'replaced', ...finalCodes };
  let ws;
  let stopped = false;
  let attempt = 0;
  let retryTimer;
  let stableTimer;
  let checkTimer;

  function open() {
    onState('connecting');
    if (stopped) return; // the callback may call stop()
    let lastHeard;
    const current = connect(endpoint, {
      protocols,
      onOpen() {
        log('relay: connected');
        lastHeard = Date.now();
        let lastPing = lastHeard;
        stableTimer = setTimeout(() => { attempt = 0; }, stableMs);
        // Compares clock times, not timer lengths, so that a Mac that wakes from sleep
        // notices the dead connection within seconds.
        checkTimer = setInterval(() => {
          const now = Date.now();
          if (now - lastHeard >= staleMs) {
            log('relay: no answer, reconnecting');
            current.close(1000, 'stale');
          } else if (now - lastPing >= pingMs || now < lastPing) {
            lastPing = now;
            current.send('ping');
          }
        }, Math.min(5_000, pingMs, staleMs));
        onOpen(current);
        onState('online');
      },
      onMessage(text) {
        lastHeard = Date.now();
        if (text !== 'pong') onText(current, text);
      },
      onError(err) {
        if (stopped) return;
        log(`relay: ${err.message}`);
        if (err.status === 401) giveUp('unauthorized');
        else if (!lastHeard) retry(); // never opened, so onClose does not follow
      },
      onClose(code) {
        clearTimeout(stableTimer);
        clearInterval(checkTimer);
        if (stopped) return;
        log(`relay: connection closed (${code})`);
        if (final[code]) giveUp(final[code]);
        else retry();
      },
    });
    ws = current;
  }

  function retry() {
    const wait = backoffMs[Math.min(attempt++, backoffMs.length - 1)];
    retryTimer = setTimeout(open, wait);
    onState('offline');
  }

  function giveUp(state) {
    stopped = true;
    onState(state);
  }

  open();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(retryTimer);
      clearTimeout(stableTimer);
      clearInterval(checkTimer);
      ws?.close(1000, 'stopped');
      onState('offline');
    },
  };
}

function normalize({ status, headers = {}, body = '' }) {
  if (!Number.isInteger(status) || status < 200 || status > 599) throw new TypeError('bad status');
  const bytes = Buffer.from(body ?? '');
  if (bytes.length > MAX_BODY) return errorResponse(502, 'response_too_large');
  // An object may hold a list for one name, as Node does for set-cookie.
  const pairs = (Array.isArray(headers) ? headers : Object.entries(headers))
    .flatMap(([name, value]) => (Array.isArray(value) ? value : [value]).map((one) => [name, String(one)]));
  return { status, headers: pairs, body: bytes };
}

function errorResponse(status, error) {
  return { status, headers: [['content-type', 'application/json']], body: Buffer.from(JSON.stringify({ error })) };
}
