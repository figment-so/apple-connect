// Sign-in for assistants (OAuth 2.1 with PKCE), all on this Mac.
// An assistant registers itself, the owner presses Allow, the assistant gets tokens.
// Tokens are random strings; only their SHA-256 is stored.
import { fetchClientDocument, isClientDocumentUrl } from './cimd.mjs';
import { dropGrant } from './control.mjs';
import { SERVICES, accessPage, allowPage, messagePage } from './pages.mjs';
import { DAY, HOUR, MINUTE, html, json, randomToken, rateLimiter, readParams, redirect, safeEqual, sha256, sha256Base64Url } from './util.mjs';

export const SCOPES = ['messages:read', 'messages:send', 'contacts:read', 'notes:read', 'reminders:read'];
export const MCP_PATH = '/mcp';

const ACCESS_TTL = HOUR;
const REFRESH_TTL = 90 * DAY; // slides forward on each use
const REFRESH_GRACE = MINUTE; // a lost answer may be asked for again for one minute
const REUSE_WATCH = 7 * DAY;
const CODE_TTL = 5 * MINUTE;
const REQUEST_TTL = 15 * MINUTE;
const ACCESS_REQUEST_TTL = DAY;
// The sign-in is open to strangers, so what they can fill has limits.
const MAX_OPEN_REQUESTS = 1000;
const MAX_UNUSED_CLIENTS = 200;
const MAX_ADDRESS = 2000;
const MAX_STATE = 4096;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// A return address is https, or http on this same computer (command-line assistants).
function parseRedirect(value) {
  try {
    const url = new URL(value);
    if (url.hash || url.username || url.password) return null;
    if (url.protocol === 'https:') return url;
    if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return url;
    return null;
  } catch { return null; }
}

// Exact match; for a loopback address the port may differ (RFC 8252: the tool picks a free port).
function redirectAllowed(client, value) {
  const wanted = parseRedirect(value);
  if (!wanted) return false;
  return client.redirectUris.some((registered) => {
    if (registered === value) return true;
    const known = parseRedirect(registered);
    return Boolean(known) && known.protocol === 'http:' && wanted.protocol === 'http:'
      && known.hostname === wanted.hostname && known.pathname === wanted.pathname && known.search === wanted.search;
  });
}

function withParams(address, params) {
  const url = new URL(address);
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) url.searchParams.set(key, value);
  return url.href;
}

const cleanName = (value, fallback) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 80) : fallback);
const scopeList = (value) => String(value ?? '').split(/\s+/).filter((scope) => SCOPES.includes(scope));
const oauthError = (error, description, status = 400) => json(status, { error, error_description: description });

// Turns the switches of an Allow form into scopes, never more than what was offered.
export function scopesFromForm(params, offeredScopes) {
  const chosen = new Set([].concat(params.service ?? []));
  const scopes = [];
  for (const service of SERVICES) {
    if (!chosen.has(service.key) || !offeredScopes.includes(service.read)) continue;
    scopes.push(service.read);
    if (service.send && offeredScopes.includes(service.send) && params.messages_level !== 'read') scopes.push(service.send);
  }
  return scopes;
}

export function createOAuth({ store, clock, owner, fetchDocument = fetchClientDocument, log = () => {} }) {
  const table = (name) => store.state[name];
  const registerByIp = rateLimiter(30, HOUR, clock);
  const registerTotal = rateLimiter(300, HOUR, clock);
  const authorizeByIp = rateLimiter(30, REQUEST_TTL, clock);
  const fetchByIp = rateLimiter(10, HOUR, clock);
  const fetchTotal = rateLimiter(100, HOUR, clock);
  const within = (request, byIp, total) => (request.caller === null || byIp.allow(request.caller)) && total.allow('all');
  // Open Allow pages, in memory only: a stranger can open them, and must not make the Mac write files.
  const requests = new Map();

  const metadata = (base) => ({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: SCOPES,
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  });

  const protectedResource = (base) => ({
    resource: `${base}${MCP_PATH}`,
    authorization_servers: [base],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'Apple Connect (self-hosted)',
  });

  // --- assistants (clients) ---

  function register(request) {
    if (!within(request, registerByIp, registerTotal)) {
      return oauthError('too_many_requests', 'Too many registrations. Try again in an hour.', 429);
    }
    const body = readParams(request);
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (uris.length < 1 || uris.length > 10 || !uris.every((uri) => typeof uri === 'string' && uri.length <= MAX_ADDRESS && parseRedirect(uri))) {
      return oauthError('invalid_redirect_uri', 'Give 1 to 10 redirect_uris: https, or http on localhost.');
    }
    const method = body.token_endpoint_auth_method ?? 'none';
    if (method !== 'none') return oauthError('invalid_client_metadata', 'Only public clients: token_endpoint_auth_method "none".');
    const client = {
      id: `ac_${randomToken(18)}`,
      name: cleanName(body.client_name, 'An assistant'),
      redirectUris: uris,
      logoUri: typeof body.logo_uri === 'string' && body.logo_uri.startsWith('https://') ? body.logo_uri.slice(0, 500) : null,
      createdAt: clock(),
    };
    table('clients')[client.id] = client;
    dropUnusedClients();
    store.save();
    return json(201, {
      client_id: client.id,
      client_id_issued_at: Math.floor(client.createdAt / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  }

  // Registration is open, so registrations that never got an Allow are dropped after a day,
  // and the oldest ones sooner when there are many.
  function dropUnusedClients() {
    const used = new Set([...Object.values(table('grants')), ...requests.values()].map((row) => row.clientId));
    const unused = Object.values(table('clients')).filter((client) => !used.has(client.id)).sort((a, b) => b.createdAt - a.createdAt);
    unused.forEach((client, index) => {
      // A new one stays at least as long as an Allow page: strangers who register many cannot push out
      // the assistant that the owner adds right now. The limits on registration keep this list short.
      const settled = client.createdAt + REQUEST_TTL < clock();
      if ((index >= MAX_UNUSED_CLIENTS && settled) || client.createdAt + DAY < clock()) delete table('clients')[client.id];
    });
  }

  async function resolveClient(clientId, request) {
    if (typeof clientId !== 'string' || !clientId || clientId.length > MAX_ADDRESS) return null;
    const known = table('clients')[clientId];
    if (!isClientDocumentUrl(clientId)) return known ?? null;
    if (known && known.fetchedAt + HOUR > clock()) return known;
    if (!within(request, fetchByIp, fetchTotal)) return known ?? null;
    try {
      const document = await fetchDocument(clientId);
      const uris = (Array.isArray(document.redirect_uris) ? document.redirect_uris : []).filter((uri) => typeof uri === 'string' && uri.length <= MAX_ADDRESS && parseRedirect(uri)).slice(0, 10);
      if (!uris.length) throw new Error('The assistant document has no usable redirect_uris.');
      const client = {
        id: clientId, name: cleanName(document.client_name, new URL(clientId).hostname), redirectUris: uris,
        logoUri: typeof document.logo_uri === 'string' && document.logo_uri.startsWith('https://') ? document.logo_uri.slice(0, 500) : null,
        createdAt: known?.createdAt ?? clock(), fetchedAt: clock(), document: true,
      };
      table('clients')[clientId] = client;
      dropUnusedClients();
      store.save();
      return client;
    } catch (error) {
      log(`client document ${clientId}: ${error.message}`);
      return known ?? null; // an older copy still works when the address is down
    }
  }

  // --- the Allow page ---

  const sameResource = (value, base) => String(value).replace(/\/$/, '') === `${base}${MCP_PATH}`;
  const invalidLink = (line) => html(400, messagePage('This link is not valid', line));

  function renderAllow(pending, id, error) {
    const client = table('clients')[pending.clientId];
    return html(error ? 403 : 200, allowPage({
      action: '/oauth/authorize',
      clientName: client?.name ?? 'An assistant',
      returnHost: new URL(pending.redirectUri).host,
      offered: SERVICES.filter((service) => pending.scopes.includes(service.read)),
      sendOffered: pending.scopes.includes('messages:send'),
      needOwnerCode: true,
      fields: { request_id: id, csrf: owner.csrf(id) },
      error,
    }));
  }

  async function authorize(request, base) {
    const query = request.query;
    if (request.caller !== null && !authorizeByIp.allow(request.caller)) return html(429, messagePage('Too many tries', 'Wait 15 minutes, then start again from your assistant.'));
    if (['state', 'redirect_uri'].some((name) => query[name] !== undefined && typeof query[name] !== 'string')
      || (query.state ?? '').length > MAX_STATE || (query.redirect_uri ?? '').length > MAX_ADDRESS) return invalidLink('Start again from your assistant.');
    const client = await resolveClient(query.client_id, request);
    if (!client) return invalidLink('This Mac does not know the assistant. Add the connector again in your assistant.');
    const redirectUri = query.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : null);
    if (!redirectUri || !redirectAllowed(client, redirectUri)) return invalidLink('The return address does not belong to the assistant.');
    const back = (params) => redirect(withParams(redirectUri, { ...params, state: query.state, iss: base }));
    if (query.response_type !== 'code') return back({ error: 'unsupported_response_type' });
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(query.code_challenge ?? '') || query.code_challenge_method !== 'S256') {
      return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required.' });
    }
    if (query.resource && !sameResource(query.resource, base)) return back({ error: 'invalid_target' });
    const asked = scopeList(query.scope);
    const scopes = asked.length ? asked : SCOPES;
    const id = `rq_${randomToken(18)}`;
    for (const [key, row] of requests) if (row.expiresAt < clock()) requests.delete(key);
    // Full: the oldest open page goes. A stranger who fills the list cannot lock new sign-ins out for long.
    while (requests.size >= MAX_OPEN_REQUESTS) requests.delete(requests.keys().next().value);
    const pending = {
      clientId: client.id, redirectUri, state: query.state ?? null, challenge: query.code_challenge,
      // send is offered only together with read
      scopes: scopes.includes('messages:send') && !scopes.includes('messages:read') ? ['messages:read', ...scopes] : scopes,
      expiresAt: clock() + REQUEST_TTL,
    };
    requests.set(id, pending);
    return renderAllow(pending, id);
  }

  async function decide(request, base) {
    const params = readParams(request);
    const id = String(params.request_id ?? '');
    const pending = requests.get(id);
    const tooOld = () => invalidLink('This page is too old. Start again from your assistant.');
    if (!pending || pending.expiresAt < clock()) return tooOld();
    if (!safeEqual(params.csrf ?? '', owner.csrf(id))) return invalidLink('Open the page again from your assistant.');
    const back = (values) => redirect(withParams(pending.redirectUri, { ...values, state: pending.state, iss: base }));
    if (params.decision !== 'allow') {
      requests.delete(id);
      return back({ error: 'access_denied' });
    }
    const check = await owner.checkCode(request, params, base);
    if (!check.ok) return renderAllow(pending, id, check.error);
    if (!requests.has(id)) return tooOld(); // a second tap came first
    const scopes = scopesFromForm(params, pending.scopes);
    if (!scopes.length) return renderAllow(pending, id, 'Turn on at least one app, or press Deny.');

    // One bot, one row: a new Allow for the same assistant replaces its earlier access.
    for (const grant of Object.values(table('grants'))) if (grant.clientId === pending.clientId) removeGrant(grant.id);
    const client = table('clients')[pending.clientId];
    const grant = {
      id: `gr_${randomToken(12)}`, clientId: pending.clientId, name: client?.name ?? 'An assistant',
      returnHost: new URL(pending.redirectUri).host, scopes,
      sendMode: params.send_mode === 'auto' ? 'auto' : 'approve',
      createdAt: clock(), lastUsedAt: null,
    };
    table('grants')[grant.id] = grant;
    const code = randomToken(32);
    table('codes')[sha256(code)] = {
      grantId: grant.id, clientId: grant.clientId, redirectUri: pending.redirectUri, challenge: pending.challenge,
      expiresAt: clock() + CODE_TTL, used: false,
    };
    requests.delete(id);
    store.save();
    log(`allowed: ${grant.name} (${scopes.join(', ')}; sending: ${scopes.includes('messages:send') ? grant.sendMode : 'off'})`);
    return redirect(withParams(pending.redirectUri, { code, state: pending.state, iss: base }), check.setCookie ? [['set-cookie', check.setCookie]] : []);
  }

  // --- tokens ---

  const removeGrant = (grantId) => dropGrant(store.state, grantId);

  function dropTokens(grantId) {
    for (const [key, row] of Object.entries(table('tokens'))) if (row.grantId === grantId) delete table('tokens')[key];
  }

  function issueTokens(grant) {
    const access = `at_${randomToken(32)}`;
    const refresh = `rt_${randomToken(32)}`;
    table('tokens')[sha256(access)] = { kind: 'access', grantId: grant.id, expiresAt: clock() + ACCESS_TTL };
    table('tokens')[sha256(refresh)] = { kind: 'refresh', grantId: grant.id, expiresAt: clock() + REFRESH_TTL };
    return {
      access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000,
      refresh_token: refresh, scope: grant.scopes.join(' '),
    };
  }

  function token(request) {
    const params = readParams(request);
    if (params.grant_type === 'authorization_code') {
      const row = table('codes')[sha256(String(params.code ?? ''))];
      if (!row || row.expiresAt < clock()) return oauthError('invalid_grant', 'The code is not valid or too old.');
      if (row.used) {
        // A code that comes twice may be stolen: end the tokens it gave.
        dropTokens(row.grantId);
        store.save();
        return oauthError('invalid_grant', 'The code was used before.');
      }
      if (params.client_id !== row.clientId) return oauthError('invalid_grant', 'The code belongs to another client.');
      if (params.redirect_uri !== undefined && params.redirect_uri !== row.redirectUri) return oauthError('invalid_grant', 'redirect_uri does not match.');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(params.code_verifier ?? '') || !safeEqual(sha256Base64Url(params.code_verifier), row.challenge)) {
        return oauthError('invalid_grant', 'code_verifier does not match.');
      }
      const grant = table('grants')[row.grantId];
      if (!grant) return oauthError('invalid_grant', 'The owner removed this access.');
      row.used = true;
      const tokens = issueTokens(grant);
      store.save();
      return json(200, tokens);
    }
    if (params.grant_type === 'refresh_token') {
      const row = table('tokens')[sha256(String(params.refresh_token ?? ''))];
      const grant = row && table('grants')[row.grantId];
      if (!row || row.kind !== 'refresh' || !grant) return oauthError('invalid_grant', 'The refresh token is not valid. Connect again.');
      if (params.client_id !== undefined && params.client_id !== grant.clientId) return oauthError('invalid_grant', 'The token belongs to another client.');
      if (row.rotatedAt && row.rotatedAt + REFRESH_GRACE < clock()) {
        // An exchanged refresh token that comes back later may be stolen: the assistant must sign in again.
        dropTokens(grant.id);
        store.save();
        return oauthError('invalid_grant', 'The refresh token was used before. Connect again.');
      }
      if (row.expiresAt < clock()) return oauthError('invalid_grant', 'The refresh token is too old. Connect again.');
      if (!row.rotatedAt) {
        row.rotatedAt = clock();
        row.expiresAt = clock() + REUSE_WATCH; // kept this long only to notice a second use
      }
      const tokens = issueTokens(grant);
      store.save();
      return json(200, tokens);
    }
    return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }

  function revoke(request) {
    const params = readParams(request);
    const row = table('tokens')[sha256(String(params.token ?? ''))];
    if (row) { dropTokens(row.grantId); store.save(); }
    return json(200, {});
  }

  // Who is calling? Returns the bot's grant, or null.
  let lastTouch = 0;
  function authenticate(request) {
    const match = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '');
    if (!match) return null;
    const row = table('tokens')[sha256(match[1])];
    if (!row || row.kind !== 'access' || row.expiresAt < clock()) return null;
    const grant = table('grants')[row.grantId];
    if (!grant) return null;
    if (clock() - lastTouch > MINUTE) { grant.lastUsedAt = clock(); lastTouch = clock(); store.save(); }
    return grant;
  }

  // --- a bot asks for more access later ---

  function requestAccess(grant, scopes, reason, base) {
    const missing = scopes.filter((scope) => !grant.scopes.includes(scope));
    if (!missing.length) return { state: 'approved', scopes: grant.scopes };
    if (missing.includes('messages:send') && !grant.scopes.includes('messages:read') && !missing.includes('messages:read')) missing.unshift('messages:read');
    // One open request per bot: a new one replaces the old one.
    for (const [key, row] of Object.entries(table('accessRequests'))) if (row.grantId === grant.id && row.state === 'approval_required') delete table('accessRequests')[key];
    const id = `ar_${randomToken(18)}`;
    table('accessRequests')[id] = { grantId: grant.id, scopes: missing, reason: reason ?? null, state: 'approval_required', expiresAt: clock() + ACCESS_REQUEST_TTL };
    store.save();
    return { requestId: id, state: 'approval_required', scopes: missing, approvalUrl: `${base}/access/${id}`, expiresAt: new Date(clock() + ACCESS_REQUEST_TTL).toISOString() };
  }

  function accessRequestState(grant, id) {
    const row = table('accessRequests')[id];
    if (!row || row.grantId !== grant.id) return null;
    const stateNow = row.state === 'approval_required' && row.expiresAt < clock() ? 'expired' : row.state;
    return { requestId: id, state: stateNow, scopes: row.scopes };
  }

  function renderAccess(row, id, error) {
    const grant = table('grants')[row.grantId];
    return html(error ? 403 : 200, accessPage({
      action: `/access/${id}`, clientName: grant.name, reason: row.reason,
      offered: SERVICES.filter((service) => row.scopes.includes(service.read) || (service.send && row.scopes.includes(service.send))),
      sendOffered: row.scopes.includes('messages:send'),
      needOwnerCode: true, fields: { csrf: owner.csrf(id) }, error,
    }));
  }

  async function accessPageFor(request, id, base) {
    const row = table('accessRequests')[id];
    const grant = row && table('grants')[row.grantId];
    if (!row || !grant || row.expiresAt < clock()) return html(404, messagePage('This request has ended', 'Ask your assistant again.'));
    if (row.state !== 'approval_required') return html(200, messagePage(row.state === 'approved' ? 'Allowed' : 'Denied', 'You can close this page.'));
    if (request.method !== 'POST') return renderAccess(row, id);
    const params = readParams(request);
    if (!safeEqual(params.csrf ?? '', owner.csrf(id))) return invalidLink('Open the page again.');
    if (params.decision !== 'allow') {
      row.state = 'denied';
      store.save();
      return html(200, messagePage('Denied', 'You can close this page.'));
    }
    const check = await owner.checkCode(request, params, base);
    if (!check.ok) return renderAccess(row, id, check.error);
    // Something else came first (a second tap, a removed bot): show what is true now.
    if (row.state !== 'approval_required' || table('accessRequests')[id] !== row || table('grants')[row.grantId] !== grant) return accessPageFor({ ...request, method: 'GET' }, id, base);
    // The read switch of Messages may already be allowed; then only "send" is new.
    const offered = [...new Set([...row.scopes, ...grant.scopes])];
    const chosen = scopesFromForm(params, offered).filter((scope) => row.scopes.includes(scope));
    grant.scopes = SCOPES.filter((scope) => grant.scopes.includes(scope) || chosen.includes(scope));
    if (chosen.includes('messages:send')) grant.sendMode = params.send_mode === 'auto' ? 'auto' : 'approve';
    row.state = chosen.length ? 'approved' : 'denied';
    store.save();
    log(`more access for ${grant.name}: ${chosen.join(', ') || 'none'}`);
    return html(200, messagePage(chosen.length ? 'Allowed' : 'Denied', 'You can close this page.'), check.setCookie ? [['set-cookie', check.setCookie]] : []);
  }

  return { metadata, protectedResource, register, authorize, decide, token, revoke, authenticate, requestAccess, accessRequestState, accessPageFor, removeGrant };
}
