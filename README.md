<p align="center"><img src="assets/figment-logo.svg" width="56" alt="Figment"></p>
<h1 align="center">Apple Connect</h1>
<p align="center">Give your AI assistant your iMessage, Contacts, Notes and Reminders.<br>From your own Mac. Nothing goes to Figment, unless you choose the Figment connector.</p>

```sh
npx github:figment-so/apple-connect
```

Choose how your assistant reaches your Mac. Paste one link into Claude, ChatGPT, Grok or Codex. Press **Allow**.

<p align="center"><img src="docs/allow-page.png" width="300" alt="The Allow page, served from your Mac"></p>

> **Want it always on, without your own Mac?** The hosted version is [Apple Connect on figment.so](https://figment.so/icloud), $39 a month.
> Or run this project on a [Dedicated Figment Mac](docs/figment-mac.md).

## What your assistant can do

- Read and search your iMessage and SMS history.
- Send messages. You approve each one, or you turn on **Send without asking**.
- Read your Contacts, Notes and Reminders.

You choose the apps for each assistant on the Allow page.

## Two free ways to connect

| | Private (default) | Easy |
|---|---|---|
| Command | `apple-connect` | `apple-connect pair` |
| Connector | Your own link | The [Figment connector](https://figment.so/icloud), with a free Figment account |
| Passes through | Your own Cloudflare account, tunnel or computer | Figment |
| Can do | Read and send | Read and send |

**Easy:** your messages pass through Figment on the way to your assistant. They are never stored. A message that waits for your approval stays on your Mac.
**Private:** nothing goes through Figment.

### Use the Figment connector

1. Run `apple-connect pair` on your Mac. Choose the apps that may be read, and if messages may be sent.
2. Confirm the code on [figment.so/icloud/pair](https://figment.so/icloud/pair), then answer `y` on your Mac.
3. Add the Figment connector to your assistant and press **Allow**.

It answers while your Mac is awake and Apple Connect runs, up to 2,000 requests a day. End it with `apple-connect unpair`, or on the same page.

## Who sees what

- **Figment:** nothing in the private way. No Figment server, no account, no telemetry. With `apple-connect pair`: what your assistant asks for passes through Figment over an encrypted connection. Figment doesn't store it, log it, or read it ([details](SECURITY.md#with-the-figment-connector)).
- **Cloudflare:** in the private way, requests pass through your own free Cloudflare account, which gives your Mac its address. With the Figment connector, they pass through Figment's Cloudflare account.
- **Your assistant's company:** what the assistant reads and writes, as with any connector.

[How it works, in detail](docs/how-it-works.md)

## Connect your assistant

The private setup prints your link. It ends in `/mcp`.

| Assistant | Where the link goes |
|---|---|
| Claude | Customize → Connectors → Add custom connector |
| ChatGPT | Plugins → + → Add custom MCP server |
| Grok | grok.com/connectors → New Connector → Custom |
| Grok Bot | In a chat, on phone or computer: send it the message that the setup prints. It adds the server and gives you the sign-in link |
| Codex | `codex mcp add apple --url <link>` then `codex mcp login apple` |
| Claude Code | `claude mcp add --transport http apple <link>` then `/mcp` |

Then press **Allow** on the page from your Mac and type your owner code.

Codex and Claude Code on the same Mac need no Cloudflare account: choose **Only assistants on this Mac**.

## React to a message

Your Mac can do something when a message comes. It works on your Mac, without Figment, while Apple Connect runs.

**Send every text from one person to a web address:**

```sh
apple-connect on message --from "+15550100001" --post https://example.com/hook
```

**Run a script on every text that you receive:** it gets the message as JSON on standard input.

```sh
apple-connect on message --run ./handler.sh
```

**Let an assistant wait for a reply:** tell it this.

```text
Ask +15550100001 if Friday works. Then wait for the answer with figment_wait_for_message and tell me.
```

`--from` also takes a name from your Contacts. More filters, the format and how to check the signature: [Event handlers](docs/event-handlers.md).

## Self-hosted or hosted

| | Self-hosted (this project) | [Hosted Apple Connect](https://figment.so/icloud) |
|---|---|---|
| Price | Free | $39 a month |
| Mac | Yours, on and awake | None needed |
| Setup | One command | Sign in on a web page |
| Always on | When your Mac is | Yes |
| Tools | 19 tools | 18 of them, plus attachments and webhooks |
| React to a message | [Event handlers](#react-to-a-message) on your Mac | Webhooks |

The 18 shared tools have the same names and the same inputs on both. `figment_wait_for_message` is only here.

## Good to know

- You need a Mac that is signed in to Messages, macOS 15 or newer, and Node 18.17 or newer. The Cloudflare road needs Node 22.19.
- The setup asks for one switch: Full Disk Access for your terminal. Then macOS asks once if your terminal may control Messages.
- A phone number needs its country code, for example +39 347 123 4567. In the US and Canada a 10-digit number works too. In other countries a local number works only for a person you already have a conversation with.
- Your assistant gets a contact's name for a phone number only when the number is certainly that contact's. Save contacts with "+" and the country code, for example +44 7700 900123, and the name shows.
- A new Cloudflare account gets its address at the first setup. It can take some minutes before the address works. The setup shows your link when it does.
- Keep the Mac on and plugged in. Apple Connect keeps it awake while it runs.
- [Commands](docs/commands.md) · [Update](#update) · [Security](SECURITY.md) · [How it works](docs/how-it-works.md) · [On a Figment Mac](docs/figment-mac.md)

## Update

```sh
npm install -g github:figment-so/apple-connect
```

Then start Apple Connect again. With `npx`, stop it and run the same command again. If it starts at login: `apple-connect service remove`, then `apple-connect service install`. Your settings and your pairing stay.

## Licence

[Apache-2.0](LICENSE). Made by [Figment](https://figment.so).
