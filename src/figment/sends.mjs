// Optional: sending for figment.so, when the owner of this Mac turned it on for the pairing (link.mjs).
// It uses the same code as the self-hosted server (../sending.mjs): one key sends at most once, whatever happens.
//
// A message waits here, on this Mac, and not at Figment:
//   hold     keeps the message on this Mac. Nothing goes out.
//   held     gives it to the page on figment.so where the owner reads it and says yes or no.
//   release  the owner said yes (or chose "Send without asking"): it goes out, once.
//   drop     the owner said no: the text is deleted here. Without an answer that happens after 10 minutes.
//   receipt  what happened to it.
import { createSending, hashOf } from '../sending.mjs';
import { forgetMessage } from '../store.mjs';
import { DAY } from '../util.mjs';

const GRANT = { id: 'figment', clientId: 'figment', name: 'Your assistant', sendMode: 'ask' };
const PERSON = /^(iMessage|SMS|RCS);-;(\+[1-9]\d{6,14}|[^\s;@]+@[^\s;@]+)$/;
const KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
const DAILY_CHATS = 40; // different conversations in 24 hours, so that Apple does not take this account for a spammer
export const SENDS = ['messages.hold', 'messages.held', 'messages.release', 'messages.drop', 'messages.receipt'];

const notSent = (reason) => ({ state: 'failed', delivery: 'not_sent', reason, retrySend: false });

/** @param {{ apple: object, store: object, clock?: () => number, confirmWaitMs?: number, notify?: (notice: object) => void }} options */
export function createSends({ apple, store, clock = Date.now, notify = () => {}, ...options }) {
  const sending = (tell) => createSending({ store, apple, clock, owner: null, maxOpen: 100, notify: tell, where: 'Approve it on figment.so.', ...options });
  const asks = sending(notify), quiet = sending(() => {});
  const holding = new Map(); // key -> a hold that is being made right now
  const idOf = (key) => `${GRANT.clientId}:${key}`;
  const recordOf = (key) => store.state.sends[idOf(key)];

  function receipt(view) {
    if (view.state === 'approval_required') return { state: 'held' };
    if (view.state === 'expired' || view.state === 'denied') return notSent(view.state);
    if (view.state === 'failed') return view.reason === 'not_delivered' ? { state: 'failed', delivery: 'failed', retrySend: false } : notSent(view.reason);
    return { state: view.state, delivery: view.state, retrySend: false };
  }
  const now = async (key) => receipt(await quiet.status(GRANT, key, ''));
  // This key can never send after this.
  function close(key) {
    if (recordOf(key)) quiet.drop(GRANT, key, { state: 'failed', reason: 'too_late' });
    else {
      store.state.sends[idOf(key)] = { idempotencyKey: key, grantId: GRANT.id, hash: '', createdAt: clock(), state: 'failed', reason: 'too_late', hint: '' };
      store.save();
    }
    return notSent('too_late');
  }
  // One more conversation than Figment's own limit for a day?
  function tooManyChats(chatGuid) {
    const chats = new Set(Object.values(store.state.sends).filter((row) => row.grantId === GRANT.id && row.sentAt + DAY > clock()).map((row) => row.asked));
    return !chats.has(chatGuid) && chats.size >= DAILY_CHATS;
  }

  return {
    // `ask`: the owner must say yes first, so this Mac shows a notice too.
    async hold({ chatGuid, text, ask } = {}, key) {
      if (!KEY.test(key ?? '') || typeof chatGuid !== 'string' || typeof text !== 'string' || !text.trim() || text.includes('\0')) return notSent('invalid_arguments');
      const person = PERSON.exec(chatGuid);
      const toPerson = person && { to: person[2], service: person[1] };
      await holding.get(key);
      const known = recordOf(key);
      if (known) {
        const same = [{ chatGuid }, ...(toPerson ? [toPerson] : [])].some((target) => hashOf(target, text) === known.hash);
        if (!same) return notSent('idempotency_conflict');
        const answer = await now(key);
        // Each answer says it: Figment checks the owner's setting for new people with this. Not saved: new.
        return answer.state === 'held' ? { ...answer, newConversation: known.isNew !== false } : answer;
      }
      if (tooManyChats(chatGuid)) return notSent('daily_chats');
      let done;
      holding.set(key, new Promise((resolve) => { done = resolve; }));
      try {
        // Figment names a new person by the id that the conversation will have.
        const isNew = Boolean(person) && !(await apple.getChat(chatGuid));
        const view = await (ask === true ? asks : quiet).send(GRANT, { ...(isNew ? toPerson : { chatGuid }), text, idempotencyKey: key }, '');
        Object.assign(recordOf(key), { asked: chatGuid, isNew });
        store.save();
        return { ...receipt(view), newConversation: isNew };
      } catch (error) { return notSent(error?.code ?? 'send_failed'); } finally { holding.delete(key); done(); }
    },
    async held({ idempotencyKey: key } = {}) {
      if (!KEY.test(key ?? '') || !recordOf(key)) return null;
      const answer = await now(key), record = recordOf(key);
      if (answer.state !== 'held') return answer;
      const { name, people } = record.recipient;
      return { state: 'held', chatGuid: record.asked, text: record.text, name, newConversation: record.isNew !== false,
        recipients: people.map((one) => (one.name ? `${one.name} (${one.address})` : one.address)) };
    },
    // `stillWanted`: asks the relay if Figment still waits for this send. A Mac that slept in between must not send late.
    async release({ idempotencyKey: key } = {}, stillWanted) {
      if (!KEY.test(key ?? '')) return notSent('invalid_arguments');
      if (!recordOf(key)) return close(key);
      if (recordOf(key).state !== 'approval_required') return now(key);
      if (tooManyChats(recordOf(key).asked)) { quiet.drop(GRANT, key, { state: 'failed', reason: 'daily_chats' }); return notSent('daily_chats'); }
      if (!(await stillWanted())) return recordOf(key).state === 'approval_required' ? close(key) : now(key);
      try { return receipt(await quiet.release(GRANT, key)); } catch (error) {
        // sending.mjs answers a failed send itself. An error here comes before the text goes to the Messages app,
        // or from a record that this Mac could not save after it.
        if (recordOf(key).sentAt) return { state: 'unknown', delivery: 'unknown', retrySend: false };
        Object.assign(recordOf(key), { state: 'failed', reason: error?.code ?? 'send_failed' });
        forgetMessage(recordOf(key));
        return notSent(error?.code ?? 'send_failed');
      }
    },
    drop({ idempotencyKey: key } = {}) {
      if (KEY.test(key ?? '')) quiet.drop(GRANT, key);
      return { state: 'dropped' };
    },
    // `close`: Figment stopped waiting for this send long ago. If it did not go out, it must never go out later.
    async receipt({ idempotencyKey: key, close: end } = {}) {
      if (!KEY.test(key ?? '')) return null;
      const answer = recordOf(key) ? await now(key) : null;
      return end === true && (!answer || answer.state === 'held') ? close(key) : answer;
    },
  };
}
