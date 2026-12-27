// The MCP endpoint: JSON-RPC over one POST address. Every answer is plain JSON (no stream, no session),
// so it passes any relay. Speaks the handshake versions (2025-xx) and the stateless one (2026-07-28).
import { MCP_PATH, SCOPES } from './oauth.mjs';
import { VERSION, empty, json } from './util.mjs';

const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MODERN = ['2026-07-28'];
const SUPPORTED = [...MODERN, ...LEGACY];
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';
const SERVER_INFO = { name: 'apple-connect', title: 'Apple Connect (self-hosted)', version: VERSION };

export function createMcp({ oauth, tools }) {
  const unauthorized = (base, hadToken) => json(401, { error: 'unauthorized', message: 'Sign in first.' }, [[
    'www-authenticate',
    `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource${MCP_PATH}", scope="${SCOPES.join(' ')}"${hadToken ? ', error="invalid_token"' : ''}`,
  ]]);

  async function handle(request, base) {
    const grant = oauth.authenticate(request);
    if (!grant) return unauthorized(base, Boolean(request.headers.authorization));
    if (request.method !== 'POST') return empty(405, [['allow', 'POST']]);

    let message;
    try { message = JSON.parse(request.body.toString('utf8')); } catch { message = null; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one JSON-RPC 2.0 message per request.' } });
    }
    if (message.id === undefined || message.id === null) return empty(202); // a notification needs no answer

    const answer = (result) => json(200, { jsonrpc: '2.0', id: message.id, result });
    const error = (code, text, data, status = 200) => json(status, { jsonrpc: '2.0', id: message.id, error: { code, message: text, ...(data ? { data } : {}) } });

    const header = request.headers['mcp-protocol-version'];
    const declared = message.params?._meta?.[META_VERSION];
    if (declared !== undefined && !MODERN.includes(declared)) {
      return error(-32022, 'Unsupported protocol version', { supported: SUPPORTED, requested: declared }, 400);
    }
    if (declared === undefined && header !== undefined && !SUPPORTED.includes(header)) {
      return error(-32022, 'Unsupported protocol version', { supported: SUPPORTED, requested: header }, 400);
    }
    // The stateless version wants a few more fields on each result.
    const modern = declared !== undefined;
    const done = (result, cacheable = false) => answer(modern
      ? { resultType: 'complete', ...result, ...(cacheable ? { ttlMs: 60_000, cacheScope: 'private' } : {}), _meta: { [META_SERVER]: SERVER_INFO } }
      : result);

    switch (message.method) {
      case 'initialize': {
        const wanted = message.params?.protocolVersion;
        return answer({
          protocolVersion: LEGACY.includes(wanted) ? wanted : LEGACY[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: tools.instructions(grant),
        });
      }
      case 'server/discover':
        return done({ supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions: tools.instructions(grant) }, true);
      case 'ping':
        return answer({});
      case 'tools/list':
        return done({ tools: tools.list(grant) }, true);
      case 'tools/call': {
        const name = message.params?.name;
        if (typeof name !== 'string') return error(-32602, 'params.name is required.');
        const outcome = await tools.call(grant, name, message.params?.arguments, base);
        return outcome.invalid ? error(-32602, outcome.invalid) : done(outcome.result);
      }
      default:
        return error(-32601, `Method not found: ${message.method}`);
    }
  }

  return { handle };
}
