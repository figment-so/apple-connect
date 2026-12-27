// Optional: sending for figment.so, when the owner of this Mac turned it on for the pairing (link.mjs).
// It uses the same code as the self-hosted server (../sending.mjs): one key sends at most once, whatever happens.
// The owner chose on figment.so if each message needs their approval. This Mac gets a message only after that.
import { createSending } from '../sending.mjs';

const GRANT = { id: 'figment', clientId: 'figment', name: 'the Figment connector', sendMode: 'auto' };
const PERSON = /^(iMessage|SMS|RCS);-;(\+[1-9]\d{6,14}|[^\s;@]+@[^\s;@]+)$/;
const KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
export const SENDS = ['messages.send', 'messages.receipt'];

const notSent = (reason) => ({ state: 'failed', delivery: 'not_sent', reason, retrySend: false });

/** @param {{ apple: object, store: object, clock?: () => number, confirmWaitMs?: number }} options */
export function createSends({ apple, store, clock = Date.now, ...options }) {
  const sending = createSending({ store, apple, clock, owner: null, ...options });
  const records = () => store.state.sends;
  const idOf = (key) => `${GRANT.clientId}:${key}`;

  function receipt(view) {
    if (view.state === 'failed') return view.reason === 'not_delivered' ? { state: 'failed', delivery: 'failed', retrySend: false } : notSent(view.reason);
    return { state: view.state, delivery: view.state, retrySend: false, ...(view.messageGuid ? { guid: view.messageGuid } : {}) };
  }
  // This key can never send after this.
  function close(key, reason) {
    records()[idOf(key)] = { idempotencyKey: key, grantId: GRANT.id, hash: '', createdAt: clock(), state: 'failed', reason, hint: '' };
    store.save();
    return notSent(reason);
  }

  return {
    // `stillWanted`: asks the relay if Figment still waits for this send. A Mac that slept in between must not send late.
    async send({ chatGuid, text } = {}, key, stillWanted) {
      if (!KEY.test(key ?? '') || typeof chatGuid !== 'string' || typeof text !== 'string' || !text.trim() || text.includes('\0')) return notSent('invalid_arguments');
      if (!records()[idOf(key)] && !(await stillWanted())) return records()[idOf(key)] ? receipt(await sending.status(GRANT, key, '')) : close(key, 'too_late');
      try {
        // Figment names a new person by the id that the conversation will have.
        const person = await apple.getChat(chatGuid) ? null : PERSON.exec(chatGuid);
        const target = person ? { to: person[2], service: person[1] } : { chatGuid };
        return receipt(await sending.send(GRANT, { ...target, text, idempotencyKey: key }, ''));
      } catch (error) {
        // sending.mjs answers a failed send itself. An error here comes before the text goes to the Messages app,
        // or from a record that this Mac could not save after it.
        return records()[idOf(key)]?.sentAt ? { state: 'unknown', delivery: 'unknown', retrySend: false } : notSent(error?.code ?? 'send_failed');
      }
    },
    // `close`: Figment stopped waiting for this send long ago. If it never came here, it must never go out later.
    async receipt({ idempotencyKey: key, close: end } = {}) {
      if (!KEY.test(key ?? '')) return null;
      if (!records()[idOf(key)]) return end === true ? close(key, 'too_late') : null;
      return receipt(await sending.status(GRANT, key, ''));
    },
  };
}
