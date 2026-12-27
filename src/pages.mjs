// The few pages a person sees: Allow, approve a message, more access. No scripts.
import { escapeHtml as e } from './util.mjs';

export const SERVICES = [
  { key: 'messages', label: 'Messages', read: 'messages:read', send: 'messages:send' },
  { key: 'contacts', label: 'Contacts', read: 'contacts:read' },
  { key: 'notes', label: 'Notes', read: 'notes:read' },
  { key: 'reminders', label: 'Reminders', read: 'reminders:read' },
];

const STYLE = `
:root{color-scheme:light dark;--bg:#f5f5f7;--card:#fff;--text:#1d1d1f;--dim:#6e6e73;--line:#e5e5ea;--blue:#0071e3;--green:#34c759;--red:#d70015}
@media(prefers-color-scheme:dark){:root{--bg:#000;--card:#1c1c1e;--text:#f5f5f7;--dim:#98989d;--line:#38383a;--blue:#0a84ff;--red:#ff453a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.4 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif}
main{max-width:400px;margin:0 auto;padding:32px 16px 24px}
h1{font-size:22px;font-weight:600;margin:0 0 4px;text-align:center}
.sub{color:var(--dim);text-align:center;margin:0 0 20px;font-size:14px}
.card{background:var(--card);border-radius:14px;overflow:hidden;margin:0 0 16px}
.row{display:flex;align-items:center;gap:12px;padding:12px 14px;border-top:1px solid var(--line)}
.row:first-child{border-top:0}
.row img{width:32px;height:32px;border-radius:7px}
.row .name{flex:1;font-weight:500}
.row select{font:inherit;font-size:14px;color:var(--dim);background:transparent;border:0;text-align:right;max-width:150px}
.sw{appearance:none;-webkit-appearance:none;width:46px;height:28px;border-radius:14px;background:var(--line);position:relative;margin:0;flex:none;transition:background .15s}
.sw::after{content:"";position:absolute;top:2px;left:2px;width:24px;height:24px;border-radius:12px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transition:left .15s}
.sw:checked{background:var(--green)}.sw:checked::after{left:20px}
.field{display:block;padding:12px 14px}
.field span{display:block;font-size:13px;color:var(--dim);margin-bottom:6px}
.field input{width:100%;font:inherit;font-size:18px;letter-spacing:1px;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text);text-transform:uppercase}
.buttons{display:flex;gap:10px}
button{flex:1;font:inherit;font-weight:600;padding:13px;border-radius:12px;border:0;background:var(--blue);color:#fff}
button.quiet{background:var(--card);color:var(--text)}
.error{color:var(--red);text-align:center;font-size:14px;margin:0 0 12px}
.bubble{background:var(--blue);color:#fff;border-radius:18px;padding:10px 14px;margin:14px;white-space:pre-wrap;overflow-wrap:anywhere}
.to{padding:12px 14px 0;color:var(--dim);font-size:14px}
footer{text-align:center;color:var(--dim);font-size:12px;margin-top:20px}
footer img{width:16px;height:16px;vertical-align:-3px;margin-right:4px}
footer a{color:inherit}
`;

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${e(title)}</title><style>${STYLE}</style></head><body><main>
${body}
<footer><img src="/logo.svg" alt="">Apple Connect on your own Mac &middot; <a href="https://figment.so">Figment</a></footer>
</main></body></html>`;
}

// Who gets the message. The name of a group is free text that anyone in it can choose,
// so the page always says "Group" and lists who is in it. <bdi>: a name cannot reorder the line.
function toLines({ group, name, people, service }) {
  const who = people.map((person) => (person.name ? `<bdi>${e(person.name)}</bdi> ${e(person.address)}` : e(person.address)));
  const by = service ? `<br>Goes as ${e(service)}, not iMessage` : '';
  if (!group) return `To ${who[0]}${by}`;
  return `To ${name ? `<bdi>${e(name)}</bdi><br>` : ''}Group, ${people.length} ${people.length === 1 ? 'person' : 'people'}:<br>${who.join('<br>')}${by}`;
}

const ownerCodeField = (needed) => (needed ? `<div class="card"><label class="field"><span>Owner code (shown on your Mac at setup)</span>
<input name="owner_code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX" required></label></div>` : '');

const hidden = (fields) => Object.entries(fields).map(([name, value]) => `<input type="hidden" name="${e(name)}" value="${e(value)}">`).join('');

function serviceRows(offered, { sendOffered }) {
  return offered.map((service) => {
    const level = service.key === 'messages' && sendOffered
      ? `<select name="messages_level" aria-label="Messages access"><option value="send" selected>Read &amp; send</option><option value="read">Read only</option></select>`
      : '';
    return `<label class="row"><img src="/icon/${service.key}.png" alt=""><span class="name">${service.label}</span>${level}
<input class="sw" type="checkbox" name="service" value="${service.key}" checked></label>`;
  }).join('');
}

const sendModeRow = (sendOffered, current = 'approve') => (sendOffered ? `<div class="card"><label class="row"><span class="name">Sending</span>
<select name="send_mode" aria-label="Sending mode"><option value="approve"${current === 'approve' ? ' selected' : ''}>Ask me each time</option>
<option value="auto"${current === 'auto' ? ' selected' : ''}>Send without asking</option></select></label></div>` : '');

export function allowPage({ action, clientName, returnHost, offered, sendOffered, needOwnerCode, fields, error }) {
  return page(`Allow ${clientName}`, `
<h1>${e(clientName)}</h1>
<p class="sub">wants to use your Mac. Returns you to ${e(returnHost)}.</p>
${error ? `<p class="error">${e(error)}</p>` : ''}
<form method="post" action="${e(action)}">${hidden(fields)}
<div class="card">${serviceRows(offered, { sendOffered })}</div>
${sendModeRow(sendOffered)}
${ownerCodeField(needOwnerCode)}
<div class="buttons"><button class="quiet" name="decision" value="deny" formnovalidate>Deny</button><button name="decision" value="allow">Allow</button></div>
</form>`);
}

export function accessPage({ action, clientName, offered, sendOffered, reason, needOwnerCode, fields, error }) {
  return page(`More access for ${clientName}`, `
<h1>${e(clientName)}</h1>
<p class="sub">asks for more access${reason ? `: ${e(reason)}` : '.'}</p>
${error ? `<p class="error">${e(error)}</p>` : ''}
<form method="post" action="${e(action)}">${hidden(fields)}
<div class="card">${serviceRows(offered, { sendOffered })}</div>
${sendModeRow(sendOffered)}
${ownerCodeField(needOwnerCode)}
<div class="buttons"><button class="quiet" name="decision" value="deny" formnovalidate>Deny</button><button name="decision" value="allow">Allow</button></div>
</form>`);
}

export function approvePage({ action, clientName, recipient, text, needOwnerCode, fields, error }) {
  return page('Send this message?', `
<h1>Send this message?</h1>
<p class="sub">${e(clientName)} wrote it.</p>
${error ? `<p class="error">${e(error)}</p>` : ''}
<form method="post" action="${e(action)}">${hidden(fields)}
<div class="card"><div class="to">${toLines(recipient)}</div><div class="bubble">${e(text)}</div></div>
${ownerCodeField(needOwnerCode)}
<div class="buttons"><button class="quiet" name="decision" value="deny" formnovalidate>Don't send</button><button name="decision" value="approve">Send</button></div>
</form>`);
}

export const messagePage = (title, line = '') => page(title, `<h1>${e(title)}</h1><p class="sub">${e(line)}</p>`);

export const homePage = () => page('Apple Connect', `<h1>Apple Connect</h1>
<p class="sub">This Mac is connected. Add this address plus <b>/mcp</b> to your assistant as a custom connector.</p>`);
