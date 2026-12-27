# Security

## Report a problem

Use **Security → Report a vulnerability** on this repository, or email **support@figment.so**.
Please do not open a public issue for a security problem. Tell us what you found and how to see it.

## What protects your data

- **Your Mac only.** The server listens on `127.0.0.1`. It reaches the internet only through the relay or tunnel that you set up.
- **You press Allow.** An assistant gets nothing until you press Allow on the page from your Mac and type your owner code. The code is asked each time an assistant is allowed or gets more access. It is shown once at setup; only a salted hash is stored.
- **You approve each message**, unless you turn on *Send without asking* for a bot. The page shows the text and who gets it; for a group, all members. A browser where you typed the owner code can approve messages for 30 days without it. A new owner code ends that.
- **No text is kept.** The text of a message is deleted after the send, when you say no, or when the request ends after 10 minutes. If the Mac cannot confirm a send, the text goes after one day.
- **Limits for strangers.** Sign-in pages, registrations and wrong codes are limited for each network. Wrong codes from others do not lock you out. Assistants that are already connected are not held back by these limits.
- **Read only.** Messages, Contacts, Notes and Reminders are opened read only. The only change Apple Connect can make is to send a message through the Messages app.
- **No stored tokens.** Access tokens are random and stored as SHA-256 hashes. They last one hour. Refresh tokens are exchanged at each use; an old one that comes back ends the access.
- **Keys in the Keychain.** The relay key and the cookie key are in your macOS Keychain.
- **No telemetry.** Apple Connect calls no Figment server. It calls Cloudflare only when you choose a Cloudflare road, and an assistant's own address only to read its public name (client ID metadata document).

## What the relay is

`relay/` is a small Cloudflare Worker that you deploy into your own Cloudflare account. It passes each request to your Mac over one connection that the Mac opens. It stores nothing and writes no logs. Read it: it is about 300 lines.

Cloudflare ends the TLS connection, so Cloudflare can technically see the traffic. If you want no middle party at all, use your own address with a tunnel that ends on your Mac (`apple-connect setup`, choice 3).

## What it does not protect against

- An assistant that you allowed can read what you allowed. Choose apps per assistant, and remove a bot with `apple-connect bots remove <number>`.
- Anyone with your owner code and your address can press Allow. Keep the code private; make a new one with `apple-connect owner-code`.
- Other programs that run as you on this Mac, also an assistant with a shell. They can read the Keychain items and the settings folder, and can run `apple-connect send-mode auto`. Run only programs that you trust.
- Your relay address shows anyone who knows it if your Mac is online. An assistant that names itself with a web address makes your Mac fetch that address once, so its owner sees your IP address.
- The free Cloudflare plan passes 100,000 requests a day. A stranger who knows your address can use them up; then nothing reaches your Mac until the next day (UTC), also for connected assistants. A new relay address keeps the stranger out: `apple-connect relay remove`, then `apple-connect setup`. The limit counts for your whole Cloudflare account, so the used requests come back only at midnight UTC.
- A stranger who knows your address and calls it from very many networks can stop NEW sign-ins for as long as the calls go on. With your own tunnel (setup choice 3) the caller's network is not known, so one caller is enough. Nothing is read or sent by this; make a new address to end it.
- Apple Connect reads a phone number without a country code by the region of your Mac (System Settings > General > Language & Region). If a contact's local number is from another country, save it with "+" and the country code. Otherwise the message can go to another person with that number in your region.
- A message that a person sends you can contain text that tries to steer your assistant. Keep *approve each message* on for assistants that read messages from strangers.
