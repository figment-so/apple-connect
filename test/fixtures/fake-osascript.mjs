// Stands in for /usr/bin/osascript in tests. It never talks to an app.
//   FAKE_OSASCRIPT_LOG        file that gets the arguments as one JSON line
//   FAKE_OSASCRIPT_APPEND_DB  chat.db that gets the message as a sent row
//   FAKE_OSASCRIPT_FAIL       1743: no permission; any other value: other error
//   FAKE_OSASCRIPT_HANG       1: never answers
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const { FAKE_OSASCRIPT_LOG: log, FAKE_OSASCRIPT_APPEND_DB: db, FAKE_OSASCRIPT_FAIL: fail, FAKE_OSASCRIPT_HANG: hang } = process.env;
const args = process.argv.slice(2);
if (log) appendFileSync(log, `${JSON.stringify(args)}\n`);

if (hang) setInterval(() => {}, 1000);
else if (fail) {
  process.stderr.write(fail === '1743'
    ? 'execution error: Not authorized to send Apple events to Messages. (-1743)\n'
    : `execution error: Messages got an error: Can’t get chat id. (-${fail})\n`);
  process.exitCode = 1;
} else if (db && args.includes('--')) { // a call without "--" is a question, not a send
  const quote = (value) => `'${value.replaceAll("'", "''")}'`;
  const [target, message] = args.slice(args.indexOf('--') + 1);
  const script = args.slice(0, args.indexOf('--')).join('\n');
  const service = script.includes('service type is SMS') ? 'SMS' : 'iMessage';
  const guid = script.includes('to chat id') ? target : `${service};-;${target}`;
  const identifier = guid.split(';').at(-1);
  const now = `${BigInt(Date.now() - Date.UTC(2001, 0, 1)) * 1_000_000n}`;
  const hasDate = execFileSync('/usr/bin/sqlite3', [db, "SELECT COUNT(*) FROM pragma_table_info('chat_message_join') WHERE name = 'message_date'"])
    .toString().trim() === '1';
  execFileSync('/usr/bin/sqlite3', ['-bail', '-cmd', '.timeout 5000', db], {
    input: `BEGIN IMMEDIATE;
      INSERT OR IGNORE INTO chat (guid, style, chat_identifier, service_name) VALUES (${quote(guid)}, 45, ${quote(identifier)}, ${quote(service)});
      INSERT INTO message (guid, text, service, date, date_read, date_delivered, is_from_me, is_sent, is_delivered)
        SELECT 'SENT-' || (ifnull(MAX(ROWID), 0) + 1), ${quote(message)}, ${quote(service)}, ${now}, 0, 0, 1, 1, 0 FROM message;
      INSERT INTO chat_message_join (chat_id, message_id ${hasDate ? ', message_date' : ''})
        SELECT ROWID, (SELECT MAX(ROWID) FROM message) ${hasDate ? `, ${now}` : ''} FROM chat WHERE guid = ${quote(guid)};
      COMMIT;`,
  });
}
