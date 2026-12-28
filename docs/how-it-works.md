# How it works

```
Assistant's cloud ──https──> your address ──> relay or tunnel ──> Apple Connect on your Mac ──> Messages, Contacts, Notes, Reminders
```

1. **Apple Connect on your Mac** is a small web server. It speaks MCP, the protocol that assistants use for connectors. It reads the databases of the Apple apps (read only) and sends through the Messages app.
2. **Your address.** An assistant's cloud must reach your Mac over https. You choose the road at setup:

| Road | You need | Address | Cost |
|---|---|---|---|
| Cloudflare relay (default) | A free Cloudflare account | `https://apple-connect-<6 characters>.<you>.workers.dev`, stays the same | Free |
| Try now | Nothing (`brew install cloudflared`) | New at each start | Free |
| My own address | A tunnel or domain that forwards to port 47600 | Yours | Yours |
| Only this Mac | Nothing | `http://localhost:47600` | Free |

3. **Allow.** The assistant opens the Allow page, which your Mac serves. You choose apps and the sending mode, type your owner code, press Allow. The assistant gets a token for those apps only.
4. **Send.** With *Ask me each time*, the assistant gets a link instead of a send. You open it, read the message, press Send.

## The Figment connector (optional)

```
Assistant's cloud ──https──> figment.so ──> Figment's relay ──> Apple Connect on your Mac ──> Messages, Contacts, Notes, Reminders
```

After `apple-connect pair`, your Mac opens one connection to Figment's relay. Your assistant uses the Figment connector, and you press Allow on figment.so. Figment asks your Mac for named reads ([`src/figment/reads.mjs`](../src/figment/reads.mjs)); your Mac answers for the apps that you left on. With sending on, it also sends a message that you allowed on figment.so ([`src/figment/sends.mjs`](../src/figment/sends.mjs)). It can run beside your own server or alone. What passes through Figment: [SECURITY.md](../SECURITY.md#with-the-figment-connector).

## The Cloudflare relay

Your Mac is behind your home router, so the internet cannot call it. The relay is a Cloudflare Worker in **your** account. Your Mac opens one connection to it and keeps it open. The relay passes each request down that connection and the answer back. It stores nothing. The code is in [`relay/`](../relay).

The free Cloudflare plan is enough: its limit is 100,000 requests a day.

Cloudflare refuses some simple scripts by their name, for example Python's `urllib` (error 1010). If you write your own client, give it a User-Agent of its own.

## The tools

18 of the 19 tools have the same names and the same inputs as [hosted Apple Connect](https://figment.so/icloud). `figment_wait_for_message` is only here, over your own link. Attachments, the webhook tools, Calendar and contact changes are hosted only. Your own Mac has [event handlers](event-handlers.md) instead of webhooks.

The tools:

`figment_list_conversations`, `figment_find_person`, `figment_list_messages`, `figment_search_messages`, `figment_wait_for_message`, `figment_send_message`, `figment_get_send_status`, `figment_list_contacts`, `figment_get_contact`, `figment_list_note_folders`, `figment_list_notes`, `figment_get_note`, `figment_search_notes`, `figment_list_reminder_lists`, `figment_list_reminders`, `figment_get_account_status`, `figment_get_messages_connection`, `figment_request_access`, `figment_get_access_request`.

## Limits

- SMS goes out through your iPhone (Text Message Forwarding must be on for this Mac).
- New group chats, Tapbacks, edits and attachments are not sent. Existing group chats work.
- Locked notes are never read.
