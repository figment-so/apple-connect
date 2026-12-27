// Sending a message. The rules:
// - one idempotencyKey sends at most once, whatever happens;
// - "ask me each time" waits for the owner's tap on the approval page;
// - after the send, the Messages database says what happened. We never send again by ourselves.
import { approvePage, messagePage } from './pages.mjs';
import { forgetMessage } from './store.mjs';
import { DAY, MINUTE, html, randomToken, readParams, safeEqual, sha256 } from './util.mjs';

const APPROVAL_TTL = 10 * MINUTE;
const DAILY_LIMIT = 500; // a runaway bot must not get the Apple account flagged for spam
const MAX_OPEN_APPROVALS = 10; // per bot: each one is a notice on the owner's screen
const WENT_OUT = new Set(['sending', 'submitted', 'delivered', 'read', 'unknown']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const hashOf = (target, text) => sha256(JSON.stringify([target, text]));

export class SendError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function createSending({ store, apple, clock, owner, notify = () => {}, log = () => {}, confirmWaitMs = 500, dailyLimit = DAILY_LIMIT, maxOpen = MAX_OPEN_APPROVALS, where = 'Open the approval link to send it.' }) {
  const sends = () => store.state.sends;
  const approvals = () => store.state.approvals;
  const keyOf = (grant, idempotencyKey) => `${grant.clientId}:${idempotencyKey}`;

  // Who gets the message, for the owner's eyes: { group, name, people: [{ name, address }] }.
  async function recipientOf({ chatGuid, to, service }) {
    const chat = to ? null : await apple.getChat(chatGuid);
    if (!to && !chat) throw new SendError('not_found', 'No conversation has this chatGuid. List conversations first.');
    const addresses = to ? [to] : chat.participants;
    const group = !to && (chat.isGroup || addresses.length > 1);
    let contacts = null;
    try { contacts = await apple.nameIndex(); } catch { /* no access to Contacts: the page shows the addresses */ }
    return {
      group, name: group ? chat.displayName : null,
      // "SMS" or "RCS" when the text does not go by iMessage, so the owner sees it.
      service: [chat?.service ?? service].find((kind) => kind === 'SMS' || kind === 'RCS') ?? null,
      people: (addresses.length || group ? addresses : [chat.chatIdentifier]).map((address) => ({ name: contacts?.lookupExact(address) ?? null, address })),
    };
  }

  const noticeName = ({ group, name, people }) => (group ? `the group ${name ?? ''}`.trim() : people[0].name ?? people[0].address);

  // What the assistant is told about one send.
  function view(record, base) {
    const out = { idempotencyKey: record.idempotencyKey, state: record.state };
    if (record.state === 'approval_required') {
      out.approvalId = record.approvalId;
      out.approvalUrl = `${base}/approve/${record.approvalId}`;
      out.expiresAt = new Date(approvals()[record.approvalId]?.expiresAt ?? clock()).toISOString();
      out.hint = 'Give the owner the approvalUrl. Then ask figment_get_send_status with the same idempotencyKey.';
    }
    if (record.messageGuid) out.messageGuid = record.messageGuid;
    if (record.chatGuid) out.chatGuid = record.chatGuid;
    if (record.to) out.to = record.to;
    if (record.sentAt) out.sentAt = new Date(record.sentAt).toISOString();
    if (record.state === 'failed') {
      out.delivery = 'not_sent';
      // No reason of our own: the Messages app took the text and then marked it "Not Delivered".
      out.reason = record.reason ?? 'not_delivered';
      out.hint = record.hint ?? 'The Messages app could not deliver it. Check on the Mac that Messages is signed in and can send.';
    }
    if (record.state === 'unknown') out.hint = 'The Mac cannot tell if the message left. Read the conversation before you send it again with a new key.';
    return out;
  }

  // Hands the text to the Messages app and reads back what happened.
  async function deliver(record, grant) {
    record.state = 'sending';
    record.baseline = await apple.maxRowId();
    record.sentAt = clock();
    if (grant.removed) { // removed while this send waited
      Object.assign(record, { state: 'failed', reason: 'access_removed', hint: 'The owner removed this assistant.' });
      forgetMessage(record);
      store.save();
      return record;
    }
    store.save(); // written before the send: a crash now can never lead to a second send
    try {
      await apple.sendText({ chatGuid: record.chatGuid ?? undefined, to: record.to ?? undefined, service: record.service ?? undefined, text: record.text });
      record.state = 'submitted';
    } catch (error) {
      if (error.code === 'timeout') record.state = 'unknown';
      else { record.state = 'failed'; record.reason = error.code ?? 'send_failed'; record.hint = error.message; }
    }
    if (record.state !== 'failed') await confirm(record, 6);
    if (record.state === 'failed' || record.messageGuid) forgetMessage(record); // keep no message text longer than needed
    store.save();
    log(`message from ${grant.name}: ${record.state}`);
    return record;
  }

  // Looks for the sent row in the Messages database.
  async function confirm(record, tries) {
    for (let attempt = 0; attempt < tries; attempt += 1) {
      const found = await apple.findSent({ afterRowId: record.baseline, text: record.text, chatGuid: record.chatGuid ?? undefined, to: record.to ?? undefined }).catch(() => null);
      if (found) {
        record.messageGuid = found.guid;
        record.chatGuid ??= found.chatGuid;
        record.state = found.state === 'pending' ? 'submitted' : found.state;
        return;
      }
      if (attempt < tries - 1) await sleep(confirmWaitMs);
    }
  }

  function sentInLastDay() {
    return Object.values(sends()).filter((record) => WENT_OUT.has(record.state) && record.createdAt + DAY > clock()).length;
  }

  const asking = new Map(); // bot -> requests that are being made right now
  function openApprovals(grant) {
    return (asking.get(grant.id) ?? 0) + Object.values(sends()).filter((record) => record.grantId === grant.id
      && record.state === 'approval_required' && approvals()[record.approvalId]?.expiresAt >= clock()).length;
  }

  // Who "to" means. A local number outside the US and Canada is only a likely person: `unproven` is then
  // the refusal for when no conversation with exactly this number exists.
  function personOf(to) {
    try { return { person: apple.normalizeRecipient(to) }; } catch (error) {
      const refusal = new SendError('invalid_recipient', error.message);
      const person = apple.fullNumber(to);
      if (!person) throw refusal;
      return { person, unproven: refusal };
    }
  }

  async function send(grant, { chatGuid, to, service, text, idempotencyKey }, base) {
    const target = to ? { to, service: service ?? 'iMessage' } : { chatGuid }; // as given
    const key = keyOf(grant, idempotencyKey);
    const hash = hashOf(target, text);
    const known = sends()[key];
    if (known) {
      if (known.hash !== hash) throw new SendError('idempotency_conflict', 'This idempotencyKey was used for another message. Use a new key for a new message.');
      return status(grant, idempotencyKey, base);
    }
    const { person, unproven } = to ? personOf(to) : {};
    if (sentInLastDay() >= dailyLimit) throw new SendError('daily_limit', `This Mac sent ${dailyLimit} messages in the last 24 hours. Try again later.`);
    if (grant.sendMode !== 'auto' && openApprovals(grant) >= maxOpen) {
      throw new SendError('too_many_open', `${maxOpen} messages already wait for the owner. Wait until the owner answers them.`);
    }
    // The record is on disk before the first wait, so two calls with one key can never both send.
    const record = {
      idempotencyKey, grantId: grant.id, hash, chatGuid: target.chatGuid ?? null, to: person ?? null, service: target.service ?? null,
      text, recipient: null, createdAt: clock(), state: 'sending',
    };
    sends()[key] = record;
    store.save();
    asking.set(grant.id, (asking.get(grant.id) ?? 0) + 1);
    try {
      // A person with no service named: go on in the conversation with exactly this person, if there is one
      // (it can be SMS or RCS). The owner's page is made after this, from the target that the text really goes to.
      if (to && (service === undefined || unproven)) {
        const [chat] = await apple.chatsWithExactly(person).catch(() => []);
        if (!chat && unproven) throw unproven;
        if (chat && service === undefined) Object.assign(record, { chatGuid: chat.guid, to: null, service: null });
      }
      record.recipient = await recipientOf({ chatGuid: record.chatGuid ?? undefined, to: record.to ?? undefined, service: record.service });
    } catch (error) {
      delete sends()[key]; // nothing left, so the key is free again
      store.save();
      throw error;
    } finally {
      const left = asking.get(grant.id) - 1;
      if (left) asking.set(grant.id, left); else asking.delete(grant.id);
    }
    if (grant.sendMode === 'auto') return view(await deliver(record, grant), base);
    record.state = 'approval_required';
    record.approvalId = `ap_${randomToken(18)}`;
    approvals()[record.approvalId] = { sendKey: key, expiresAt: clock() + APPROVAL_TTL };
    store.save();
    notify({ title: `${grant.name} wants to send a message`, body: `To ${noticeName(record.recipient)}. ${where}` });
    return view(record, base);
  }

  async function status(grant, idempotencyKey, base) {
    const record = sends()[keyOf(grant, idempotencyKey)];
    if (!record) throw new SendError('not_found', 'No send has this idempotencyKey.');
    if (record.state === 'approval_required' && (approvals()[record.approvalId]?.expiresAt ?? 0) < clock()) {
      record.state = 'expired';
      forgetMessage(record);
      store.save();
    }
    // "sending" after a restart means the Mac stopped in the middle: look in the database.
    if (['sending', 'unknown'].includes(record.state) || (record.state === 'submitted' && !record.messageGuid)) {
      if (record.text) await confirm(record, 1);
      if (record.state === 'sending') record.state = 'unknown';
      if (record.messageGuid) forgetMessage(record);
      store.save();
    } else if (record.messageGuid && ['submitted', 'delivered'].includes(record.state)) {
      const now = await apple.getStatus(record.messageGuid).catch(() => null);
      if (now && now.state !== 'pending' && now.state !== record.state) { record.state = now.state; store.save(); }
    }
    return view(record, base);
  }

  // The owner said yes or no at another place than the approval page (figment/sends.mjs).
  const waits = (record) => record?.state === 'approval_required' && approvals()[record.approvalId]?.expiresAt >= clock();
  async function release(grant, idempotencyKey) {
    const record = sends()[keyOf(grant, idempotencyKey)];
    if (waits(record)) return view(await deliver(record, grant), '');
    return status(grant, idempotencyKey, '');
  }
  function drop(grant, idempotencyKey, end = { state: 'denied' }) {
    const record = sends()[keyOf(grant, idempotencyKey)];
    if (record?.state !== 'approval_required') return;
    Object.assign(record, end);
    forgetMessage(record);
    store.save();
  }

  // The approval page: the owner sees the text and the recipient, then taps Send.
  async function approvalPage(request, id, base) {
    const approval = approvals()[id];
    const record = approval && sends()[approval.sendKey];
    const grant = record && store.state.grants[record.grantId];
    if (!record || !grant) return html(404, messagePage('This request has ended', 'Ask your assistant again.'));
    if (record.state !== 'approval_required') {
      const title = { denied: 'Not sent', expired: 'This request has ended', failed: 'Not sent' }[record.state] ?? 'Sent';
      return html(200, messagePage(title, record.state === 'failed' ? record.hint : 'You can close this page.'));
    }
    if (approval.expiresAt < clock()) return html(410, messagePage('This request has ended', 'Ask your assistant again.'));
    // The bot can open this page too: it sees names from Contacts only if it may read Contacts.
    const showNames = owner.signedIn(request) || grant.scopes.includes('contacts:read');
    const recipient = showNames ? record.recipient : { ...record.recipient, people: record.recipient.people.map(({ address }) => ({ address })) };
    const render = (error) => html(error ? 403 : 200, approvePage({
      action: `/approve/${id}`, clientName: grant.name, recipient, text: record.text,
      needOwnerCode: !owner.signedIn(request), fields: { csrf: owner.csrf(id) }, error,
    }));
    if (request.method !== 'POST') return render();
    const params = readParams(request);
    if (!safeEqual(params.csrf ?? '', owner.csrf(id))) return html(400, messagePage('This link is not valid', 'Open the page again.'));
    if (params.decision !== 'approve') {
      record.state = 'denied';
      forgetMessage(record);
      store.save();
      return html(200, messagePage('Not sent', 'You can close this page.'));
    }
    const check = await owner.checkSend(request, params, base);
    if (!check.ok) return render(check.error);
    if (record.state !== 'approval_required') return approvalPage(request, id, base); // a second tap came first
    await deliver(record, grant);
    const cookie = check.setCookie ? [['set-cookie', check.setCookie]] : [];
    if (record.state === 'failed') return html(200, messagePage('Not sent', record.hint), cookie);
    return html(200, messagePage(record.state === 'unknown' ? 'Check the conversation' : 'Sent', record.state === 'unknown'
      ? 'The Mac cannot tell if the message left.' : 'You can close this page.'), cookie);
  }

  return { send, status, release, drop, approvalPage };
}
