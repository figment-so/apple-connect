# Apple Connect relay

A small Cloudflare Worker for your own free Cloudflare account. It gives the Mac at home a
public https address. The Mac connects out to it, so your router needs no open port.

**What it sees:** every request and response, in clear text, inside your own Cloudflare account.

**What it stores:** nothing. No database writes, no logs. Requests in flight are in memory only.

**Who may use the Mac:** the relay does not decide that. The server on the Mac checks each request.
`RELAY_SECRET` only proves that a connection comes from your Mac.

## Deploy by hand

You need Node 22.19 or later. Use a long random secret (letters, digits, `-` and `_`).

    npm install
    npx wrangler deploy
    npx wrangler secret put RELAY_SECRET

In a new Cloudflare account, the first deploy asks you to register a `workers.dev` name. Answer `y`
and type any free name. It becomes part of the address of every Worker in the account.

`GET /__relay/health` then shows `{"ok":true,"mac":"offline"}` until the Mac connects.
Remove it with `npx wrangler delete`.

Test on your own computer, without a Cloudflare account: `npm test`.
