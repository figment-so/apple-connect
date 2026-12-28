# Commands

```
apple-connect                 set up (first time), then start
apple-connect start           start the server (--try: trial tunnel, no account)
apple-connect status          what works now
apple-connect bots            connected assistants (bots remove <number>)
apple-connect send-mode ask|auto [number]
apple-connect owner-code      make a new owner code
apple-connect on message      do something when a message comes (--from <person> --post <url> | --run <command>)
apple-connect handlers        what you set up with "on" (handlers test|secret|remove <number>)
apple-connect setup           choose again how the assistant reaches this Mac
apple-connect service install|remove     start at login
apple-connect pair            use this Mac with the Figment connector (--apps messages,notes)
apple-connect unpair          end that
apple-connect figment-sending on|off     may assistants send messages through it
apple-connect relay remove    delete the relay from your Cloudflare account
apple-connect reset           delete everything Apple Connect stored on this Mac
```

Stop the server before `setup`, `relay remove` or `reset`. The other commands work while it runs.

Without an install, put `npx github:figment-so/apple-connect` in place of `apple-connect`.
To install: `npm install -g github:figment-so/apple-connect`.

## Where things are

- Settings and bots: `~/Library/Application Support/Apple Connect` (only your user can read it).
- Event handlers: `handlers.json` in the same folder. [How they work](event-handlers.md).
- Keys: macOS Keychain, service `so.figment.apple-connect.self-hosted`.
- The server: `127.0.0.1`, port 47600.

## Develop

```
npm test                # server and Apple readers, on synthetic data
npm run test:relay      # the Cloudflare relay in Cloudflare's local runner (Node 22.19+)
```

Tests never read your own Messages, Contacts, Notes or Reminders. They build sample databases in a temp folder.
