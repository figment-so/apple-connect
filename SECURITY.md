# Security

## Report a problem

Use **Security → Report a vulnerability** on this repository, or email **support@figment.so**.
Please do not open a public issue for a security problem. Tell us what you found and how to see it.

## What protects your data

- **Your Mac only.** The server listens on `127.0.0.1`. It reaches the internet only through the relay or tunnel that you set up, or through the Figment connector if you pair this Mac.
- **You press Allow.** An assistant gets nothing until you press Allow on the page from your Mac and type your owner code. The code is asked each time an assistant is allowed or gets more access. It is shown once at setup; only a salted hash is stored.
- **You approve each message**, unless you turn on *Send without asking* for a bot. The page shows the text and who gets it; for a group, all members. A browser where you typed the owner code can approve messages for 30 days without it. A new owner code ends that.
- **No text is kept.** The text of a message is deleted after the send, when you say no, or when the request ends after 10 minutes. If the Mac cannot confirm a send, the text goes after one day.
- **Limits for strangers.** Sign-in pages, registrations and wrong codes are limited for each network. Wrong codes from others do not lock you out. Assistants that are already connected are not held back by these limits.
- **Read only.** Messages, Contacts, Notes and Reminders are opened read only. The only change Apple Connect can make is to send a message through the Messages app.
- **No stored tokens.** Access tokens are random and stored as SHA-256 hashes. They last one hour. Refresh tokens are exchanged at each use; an old one that comes back ends the access.
- **Keys in the Keychain.** The relay key, the cookie key and the key for Figment are in your macOS Keychain.
- **No telemetry.** Apple Connect calls no Figment server, unless you run `apple-connect pair` or choose Figment in the setup. It calls Cloudflare only when you choose a Cloudflare road, your event handler's address when you set one up, and an assistant's own address only to read its public name (client ID metadata document).

- **Event handlers do what you set up.** With `apple-connect on`, new messages go to the web address or the command that you gave, and nowhere else. An assistant cannot make a handler through Apple Connect. A web address gets the whole message, so give only one that you trust. A command runs with your own rights. `events.json` holds ids of messages, no text. The keys for signatures are in the Keychain. The web address itself is in `handlers.json`, also when it holds a key.

## What the relay is

`relay/` is a small Cloudflare Worker that you deploy into your own Cloudflare account. It passes each request to your Mac over one connection that the Mac opens. It stores nothing and writes no logs. Read it: it is about 300 lines.

Cloudflare ends the TLS connection, so Cloudflare can technically see the traffic. If you want no middle party at all, use your own address with a tunnel that ends on your Mac (`apple-connect setup`, choice 3).

## With the Figment connector

This part is off until you pair this Mac. Self-hosted, nothing goes through Figment.

- **What passes through.** What your assistant asks for goes from your Mac through Figment to your assistant, over encrypted connections. Figment doesn't store it, log it, or read it. That is also true for a message to send: while it waits for your approval it is kept on this Mac, and the approval page on figment.so asks this Mac for it when you open it. Figment keeps that a send was asked for, by which assistant, when, and the result. The connections end at Figment's relay and servers, which hold the answer in memory only to deliver it.
- **What Figment stores.** Your Figment account, the name of this Mac, its app version, the apps that you left on, the hash of its key, the number of its requests for each day, the assistants that you allowed, and an activity list: the time, the assistant, the action and the result, without content, for 400 days. If you allow single conversations only, their ids stay with that permission. Deleted records can stay in backups for some time after that. The [privacy page](https://figment.so/privacy#own-mac) has the details.
- **One connection, from your Mac.** Your Mac opens one connection to Figment's relay. No port is open at your home. A pairing belongs to one Figment account. Each Mac has its own key, made on that Mac. Figment gets only its SHA-256, and the relay checks the key when your Mac connects.
- **Named operations only.** Figment can ask for the reads in [`src/figment/reads.mjs`](src/figment/reads.mjs), for the apps that you left on. If you turn sending on, it can also ask for the send operations in [`src/figment/sends.mjs`](src/figment/sends.mjs). Nothing else can be changed or deleted, and no command can be run.
- **You decide about sending, twice.** On this Mac: sending is on or off (`apple-connect figment-sending off`). On figment.so: each bot asks you for each message, or sends without asking, if you choose that.
- **A message goes out once, and never late.** Before a send, this Mac asks the relay if Figment still waits for it. After a sleep, an old request is not sent.
- **A pairing needs both sides.** You confirm the code on figment.so, signed in. Then your Mac shows the account and asks you. A code works once, for 10 minutes.
- **End it on either side.** `apple-connect unpair`, or **Disconnect this Mac** on figment.so. Then the key opens nothing.

## What it does not protect against

- An assistant that you allowed can read what you allowed. Choose apps per assistant, and remove a bot with `apple-connect bots remove <number>`.
- Anyone with your owner code and your address can press Allow. Keep the code private; make a new one with `apple-connect owner-code`.
- Other programs that run as you on this Mac, also an assistant with a shell. They can read the Keychain items and the settings folder, and can run `apple-connect send-mode auto`. Run only programs that you trust.
- Your relay address shows anyone who knows it if your Mac is online. An assistant that names itself with a web address makes your Mac fetch that address once, so its owner sees your IP address.
- The free Cloudflare plan passes 100,000 requests a day. A stranger who knows your address can use them up; then nothing reaches your Mac until the next day (UTC), also for connected assistants. A new relay address keeps the stranger out: `apple-connect relay remove`, then `apple-connect setup`. The limit counts for your whole Cloudflare account, so the used requests come back only at midnight UTC.
- A stranger who knows your address and calls it from very many networks can stop NEW sign-ins for as long as the calls go on. With your own tunnel (setup choice 3) the caller's network is not known, so one caller is enough. Nothing is read or sent by this; make a new address to end it.
- Apple Connect reads a phone number without a country code by the region of your Mac (System Settings > General > Language & Region). If a contact's local number is from another country, save it with "+" and the country code. Otherwise the message can go to another person with that number in your region.
- A message that a person sends you can contain text that tries to steer your assistant. Keep *approve each message* on for assistants that read messages from strangers.
