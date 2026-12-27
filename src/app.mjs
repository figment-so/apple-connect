// Puts the parts together: one function that answers one request.
// The local web server and the relay client both call it, so both roads behave the same.
import fs from 'node:fs';
import { createMcp } from './mcp.mjs';
import { MCP_PATH, createOAuth } from './oauth.mjs';
import { OWNER_COOKIE, ownerCodeMatches, ownerCookie, ownerCookieValid } from './owner.mjs';
import { homePage, messagePage } from './pages.mjs';
import { createSending } from './sending.mjs';
import { RUNS_ALREADY } from './store.mjs';
import { createTools } from './tools.mjs';
import { MINUTE, callerKey, empty, hmac, html, json, paramsToObject, parseCookies, randomToken, rateLimiter } from './util.mjs';

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const LOGO = new URL('../assets/figment-logo.svg', import.meta.url);
// Assistants that run in a browser need these; a token, not a cookie, guards the data.
const CORS = [['access-control-allow-origin', '*'], ['access-control-allow-headers', 'authorization, content-type, mcp-protocol-version, mcp-method, mcp-name'],
  ['access-control-allow-methods', 'GET, POST, OPTIONS'], ['access-control-expose-headers', 'www-authenticate']];
const OPEN_PATHS = (path) => path.startsWith('/.well-known/') || path === MCP_PATH || path === '/oauth/token' || path === '/oauth/register' || path === '/oauth/revoke';

// `reach`: how the Mac is reached in this run ({ publicUrl }); without it, the saved setup counts.
const GREY_TILE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4efMBAAUhApMKL6qjAAAAAElFTkSuQmCC', 'base64');

export function createApp({ store, secrets, apple, icons = { get: async () => null }, clock = Date.now, notify, log = () => {}, fetchDocument, confirmWaitMs, reach }) {
  if (!store.own()) throw new Error(RUNS_ALREADY);
  let cookieKey = secrets.get('cookie-key');
  if (!cookieKey) { cookieKey = randomToken(32); secrets.set('cookie-key', cookieKey); }

  // --- who is the owner? ---
  const wrongCodes = rateLimiter(5, 10 * MINUTE, clock);
  const wrongCodesAll = rateLimiter(50, 10 * MINUTE, clock);
  const owner = {
    signedIn: (request) => ownerCookieValid(cookieKey, store.config.ownerCode, parseCookies(request.headers.cookie)[OWNER_COOKIE], clock),
    csrf: (id) => hmac(cookieKey, `form.${id}`),
    // Used when the owner presses Allow or Send. Only the code allows an assistant.
    async checkCode(request, params, base) {
      // The try counts before the slow check, so many tries at once do not pass the limit.
      if (request.caller && !wrongCodes.allow(request.caller)) return { ok: false, error: 'Too many wrong codes. Wait 10 minutes.' };
      if (await ownerCodeMatches(store.config.ownerCode, params.owner_code)) {
        wrongCodes.clear(request.caller);
        return { ok: true, setCookie: ownerCookie(cookieKey, store.config.ownerCode, clock, base.startsWith('https:')) };
      }
      // No total limit: strangers could lock the owner out with it, and 60 bits cannot be guessed.
      if (wrongCodesAll.allow('all') && wrongCodesAll.count('all') === 50) log('50 wrong owner codes in 10 minutes: someone else tries your address.');
      return { ok: false, error: 'That owner code is not right. It was shown on your Mac at setup.' };
    },
    // One message: a browser that gave the code before is enough.
    checkSend: async (request, params, base) => (owner.signedIn(request) ? { ok: true } : owner.checkCode(request, params, base)),
  };

  const oauth = createOAuth({ store, clock, owner, fetchDocument, log });
  const sending = createSending({ store, apple, clock, owner, notify, log, ...(confirmWaitMs === undefined ? {} : { confirmWaitMs }) });
  const tools = createTools({ apple, oauth, sending, clock, log });
  const mcp = createMcp({ oauth, tools });

  // The public address when the request came over it, the local address for a local call.
  // Any other Host is refused: a web page must not reach this server under a false name.
  function baseFor(request) {
    const publicUrl = (reach ?? store.config).publicUrl || null;
    if (request.via === 'relay') return publicUrl;
    const host = String(request.headers.host ?? '').toLowerCase();
    if (publicUrl && host === new URL(publicUrl).host) return publicUrl;
    if (LOCAL_HOST.test(host)) return `http://${host}`;
    return null;
  }

  // A form of ours comes from our own page. Another site, or another port on this Mac, is refused.
  function foreignForm({ method, pathname, headers }, base) {
    if (method !== 'POST' || !(pathname === '/oauth/authorize' || pathname.startsWith('/approve/') || pathname.startsWith('/access/'))) return false;
    return headers.origin !== undefined && headers.origin !== base && headers.origin !== (reach ?? store.config).publicUrl;
  }

  async function route(request, base) {
    const { method, pathname } = request;
    const get = method === 'GET' || method === 'HEAD';
    if (foreignForm(request, base)) return html(403, messagePage('Not allowed', 'Open the page again from your assistant.'));
    if (pathname === MCP_PATH) return mcp.handle(request, base);
    if (get && pathname === '/') return html(200, homePage());
    if (get && pathname === '/healthz') return json(200, { ok: true });
    if (get && pathname === '/logo.svg') return { status: 200, headers: [['content-type', 'image/svg+xml'], ['cache-control', 'max-age=86400']], body: fs.readFileSync(LOGO) };
    if (get && pathname.startsWith('/icon/')) {
      const picture = await icons.get(pathname.slice(6).replace(/\.png$/, ''));
      // No icon to read on this Mac: a plain grey tile, so the page keeps its shape.
      return { status: 200, headers: [['content-type', 'image/png'], ['cache-control', picture ? 'max-age=86400' : 'max-age=60']], body: picture ?? GREY_TILE };
    }
    if (get && pathname.startsWith('/.well-known/oauth-protected-resource')) return json(200, oauth.protectedResource(base));
    if (get && (pathname.startsWith('/.well-known/oauth-authorization-server') || pathname.startsWith('/.well-known/openid-configuration'))) return json(200, oauth.metadata(base));
    if (method === 'POST' && pathname === '/oauth/register') return oauth.register(request);
    if (get && pathname === '/oauth/authorize') return oauth.authorize(request, base);
    if (method === 'POST' && pathname === '/oauth/authorize') return oauth.decide(request, base);
    if (method === 'POST' && pathname === '/oauth/token') return oauth.token(request);
    if (method === 'POST' && pathname === '/oauth/revoke') return oauth.revoke(request);
    if ((get || method === 'POST') && pathname.startsWith('/approve/')) return sending.approvalPage(request, pathname.slice(9), base);
    if ((get || method === 'POST') && pathname.startsWith('/access/')) return oauth.accessPageFor(request, pathname.slice(8), base);
    return json(404, { error: 'not_found' });
  }

  async function handle(request) {
    try {
      const url = new URL(request.path, 'http://mac.invalid');
      const full = { ...request, caller: callerKey(request.remoteIp), pathname: url.pathname, query: paramsToObject(url.searchParams), headers: request.headers ?? {}, body: request.body ?? Buffer.alloc(0) };
      const base = baseFor(full);
      if (!base) return html(421, messagePage('Wrong address', 'Open Apple Connect with the address that the setup command gave you.'));
      const open = OPEN_PATHS(url.pathname);
      if (full.method === 'OPTIONS') return empty(open ? 204 : 405, open ? CORS : []);
      const response = await route(full, base);
      if (open) response.headers.push(...CORS);
      if (full.method === 'HEAD') response.body = '';
      return response;
    } catch (error) {
      log(`request failed: ${error?.stack ?? error}`);
      return json(500, { error: 'internal_error' });
    }
  }

  return { handle, oauth, sending, tools };
}
