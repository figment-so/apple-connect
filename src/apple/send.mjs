// Sends a message through the Messages app with AppleScript. Recipient and text
// are arguments of the script, never part of its source, so no text can change
// what the script does.
import { execFile } from 'node:child_process';
import { AppleError, fullNumber, isNorthAmerica, isPhone } from './util.mjs';

const TO_CHAT = [
  'on run argv',
  'tell application "Messages" to send (item 2 of argv) to chat id (item 1 of argv)',
  'end run',
];

const toPerson = (serviceType) => [
  'on run argv',
  'set theRecipient to item 1 of argv',
  'set theText to item 2 of argv',
  'tell application "Messages"',
  `set theAccount to first account whose service type is ${serviceType} and enabled is true`,
  'send theText to participant theRecipient of theAccount',
  'end tell',
  'end run',
];

// SMS and RCS both go through the paired iPhone, which Messages shows as the
// SMS account.
const SCRIPTS = { iMessage: toPerson('iMessage'), SMS: toPerson('SMS'), RCS: toPerson('SMS') };

// The address of a person who can be new on this Mac. A local number counts only in the US and Canada;
// elsewhere it needs a conversation that proves it (see send in ../sending.mjs).
export function normalizeRecipient(to, region) {
  const text = String(to ?? '').trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return text.toLowerCase();
  const written = text.replace(/[[\]]/g, '');
  const full = /^\D*\+/.test(written) ? fullNumber(written, region) : null; // no country code starts with 0; "+44 (0)7700 900123" is +447700900123
  if (full) return full;
  const phone = written.replace(/[\s().\-\u2010-\u2013]/g, '');
  const local = isNorthAmerica(region) && /^[1-9]\d+$/.test(phone) ? fullNumber(phone, region) : null;
  if (local) return local;
  throw new AppleError('invalid_arguments', isPhone(text)
    ? 'Give the number with its country code: "+", country code, number. Example: +39 347 123 4567. Nothing was sent.'
    : 'Give an email address, or a phone number with its country code. Example: +39 347 123 4567. Nothing was sent.');
}

const PERMISSION_HINT = 'This terminal may not control Messages. Open System Settings > Privacy & Security > Automation, ' +
  'turn on Messages for your terminal app, then try again.';
const noPermission = (stderr) => /-1743|Not authorized to send Apple events/i.test(stderr);

// Asks Messages a question that changes nothing. At the first call macOS asks the
// person if this terminal may control Messages; the call waits for that answer.
export function createSendCheck({ osascriptBin }) {
  return function checkSend({ timeoutMs = 120_000 } = {}) {
    return new Promise((resolve, reject) => {
      execFile(osascriptBin, ['-e', 'tell application "Messages" to count of accounts'], { timeout: timeoutMs }, (error, _stdout, stderr) => {
        if (!error) return resolve({ ok: true });
        if (error.killed) return reject(new AppleError('timeout', 'macOS still waits for your answer. Press Allow in the question on the screen.'));
        if (noPermission(stderr)) return reject(new AppleError('permission_denied', PERMISSION_HINT));
        reject(new AppleError('unavailable', 'The Messages app did not answer. Open it once and sign in.'));
      });
    });
  };
}

export function createSender({ osascriptBin, region, timeoutMs = 30_000 }) {
  return async function sendText({ chatGuid, to, service = 'iMessage', text } = {}) {
    if ((chatGuid === undefined) === (to === undefined)) {
      throw new AppleError('invalid_arguments', 'Give either chatGuid or to, not both.');
    }
    if (typeof text !== 'string' || text === '' || text.includes('\0')) {
      throw new AppleError('invalid_arguments', 'text must be a text that is not empty.');
    }
    if (!Object.hasOwn(SCRIPTS, service)) throw new AppleError('invalid_arguments', 'service must be iMessage, SMS or RCS.');
    if (chatGuid !== undefined && (typeof chatGuid !== 'string' || chatGuid === '' || chatGuid.includes('\0'))) {
      throw new AppleError('invalid_arguments', 'chatGuid must be the id of a conversation.');
    }
    const script = chatGuid === undefined ? SCRIPTS[service] : TO_CHAT;
    // "--" ends the options, so a text that starts with "-" stays a text.
    const args = [...script.flatMap((line) => ['-e', line]), '--', chatGuid ?? normalizeRecipient(to, region), text];

    return new Promise((resolve, reject) => {
      execFile(osascriptBin, args, { timeout: timeoutMs }, (error, _stdout, stderr) => {
        if (!error) return resolve({ ok: true });
        // -1712: Messages itself did not answer in time.
        if (error.killed || stderr.includes('-1712')) {
          return reject(new AppleError(
            'timeout',
            'Messages did not answer in time. It is not known if the message was sent. Check the conversation before you send it again.',
          ));
        }
        if (noPermission(stderr)) return reject(new AppleError('permission_denied', PERMISSION_HINT));
        reject(new AppleError('send_failed', `Messages did not send the message: ${stderr.trim() || error.message}`));
      });
    });
  };
}
