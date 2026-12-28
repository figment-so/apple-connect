# Event handlers

An event handler does one thing when a message comes: it posts to a web address, or it runs a command. Handlers work while Apple Connect runs on your Mac (`apple-connect start`, or [at login](commands.md)). A new handler works at once, without a restart.

```sh
apple-connect on message --from "+15550100001" --post https://example.com/hook
apple-connect on message --chat "Camping Trip" --direction both --run ./handler.sh
apple-connect on message --with "Alex Smith" --contains invoice --run "cat >> invoices.txt"
apple-connect on reaction --post http://localhost:3000/hook
```

## Filters

Without a filter, a handler gets all messages that you receive.

| Option | Meaning |
|---|---|
| `--from <person>` | Only what this person writes, also in groups. Repeat it for more people |
| `--to <person>` | Only what you write to this person, not in groups |
| `--with <person>` | Both |
| `--chat <group>` | Only this group (its name), or one conversation (its `chatGuid`) |
| `--direction received\|sent\|both` | Default: `received` |
| `--contains <text>` | Only messages with this text. Not case sensitive |

A person is a phone number with its country code, an email address, or a name in your Contacts. A name is looked up once, when you make the handler. After a change in Contacts, make the handler again.

`on reaction` is for Tapbacks, for example a heart. They are not in `on message`.

A script that answers messages should not use `--direction both`: it would also get its own answers.

## The event

```json
{
  "id": "evt_0123456789abcdef0123456789abcdef",
  "type": "messages.new",
  "connectionId": "local",
  "newestMessageAt": "2026-12-28T10:15:02.000Z",
  "countDelta": 1,
  "observedAt": "2026-12-28T10:15:03.000Z",
  "handlerId": "k3x9a0bq",
  "message": {
    "guid": "6C9B…", "text": "See you at 5", "date": "2026-12-28T10:15:02.000Z", "isFromMe": false,
    "handle": "+15550100001", "chatGuid": "iMessage;-;+15550100001", "chatIdentifier": "+15550100001",
    "isGroup": false, "service": "iMessage"
  },
  "contactNames": { "+15550100001": "Alex Smith" }
}
```

A reaction has the type `reactions.new`, and `message.reaction` says which one. A command gets this JSON on standard input.

The first fields, the headers and the signature are the same as in the webhook of [hosted Apple Connect](https://figment.so/icloud), so one receiver can serve both. The hosted event has no `message`: there you read it with a second call.

## Check the signature

Each post has three headers: `Figment-Webhook-Id`, `Figment-Webhook-Timestamp` (Unix seconds) and `Figment-Webhook-Signature`. The signature is `v1=` and the hex HMAC-SHA256 of `timestamp + "." + body` with your secret. `apple-connect on` shows the secret, and later `apple-connect handlers secret <number>`.

```js
const crypto = require('node:crypto');

// rawBody: the exact request body as a string. headers: lower-case header names.
function isReal(rawBody, headers, secret) {
  const timestamp = headers['figment-webhook-timestamp'] || '';
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = Buffer.from('v1=' + crypto.createHmac('sha256', secret).update(timestamp + '.' + rawBody).digest('hex'));
  const given = Buffer.from(headers['figment-webhook-signature'] || '');
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
```

## When something fails

- **Web address:** answer with a `2xx` status within 10 seconds. Otherwise the event comes again after 15 seconds, 1 minute, 5 minutes, 30 minutes, 2 hours and 6 hours. Then it is dropped. The `id` stays the same, so you can leave out an event that you have seen. A later message does not wait for an earlier one that failed.
- **Command:** it runs once for each message and is not tried again. After 10 minutes, or when Apple Connect stops, it is ended. The next message waits until the command has ended.
- One handler never holds up another. `apple-connect handlers` shows the last result and what waits.
- A handler gets no message from before it was made. After a time when Apple Connect did not run, it gets the messages that came in between.

`apple-connect handlers test <number>` sends a made-up message, with `"test": true`.

## The file

The handlers are in `~/Library/Application Support/Apple Connect/handlers.json`. You can edit it. A minimal one:

```json
[
  { "on": "message", "people": ["+15550100001"], "post": "http://localhost:3000/hook" },
  { "on": "message", "run": "/Users/me/handler.sh" }
]
```

The other fields are `direction`, `chat` (a `chatGuid`), `contains`, `cwd` (the folder for the command) and `path` (its `PATH`).

## For assistants: wait for a reply

Most assistants cannot be called by a server, so a push would not reach them. `figment_wait_for_message` works in each of them: the call stays open until a message comes, for at most 50 seconds, and then gives the message. When nothing came, the assistant calls it again with the `cursor` of the result, and misses nothing.

It works over your own link, not over the Figment connector. An assistant waits only while it works on your request. To start an assistant later, when a message comes, use a handler with `--run` or `--post`.
