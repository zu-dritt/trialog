// The supervisor's page: one place to follow every seat (David, 12:5x: «a web server I can
// connect to, to follow along»). 127.0.0.1 only, behind its own key (not the budget key the seats
// hold, so a seat cannot stop another). The page shows each seat's state, the job it is on, its
// runs today and ≈ CHF, and has Stop, Restart, Cancel turn and Open console. Above the seats:
// the plan quota the seats share, as two bars (five-hour and weekly limit) with the advice line.
// It wears the hub's dark look (app/globals.css) and links back to the hub, as the Roadmap does.
// Under the heading: the version the checkout is on, and an Update button when the upstream branch
// has a newer commit (update.ts decides what an update may do; the page only asks).
import { closeSync, openSync, readSync, statSync } from 'node:fs';

/** What a seat is doing, from the tail of its events.jsonl. */
export interface JobNow {
  /** Message ids of the running turn, or null when no turn runs. */
  ids: number[] | null;
  since: string | null;
  /** The last finished turn, for «last: #n at hh:mm». */
  lastIds: number[] | null;
  lastAt: string | null;
}

/** Reads the last turn and whether it finished. Pure over the text of the log. */
export function jobFromEvents(text: string): JobNow {
  let open: { ids: number[]; at: string } | null = null;
  let last: { ids: number[]; at: string } | null = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e: { kind?: unknown; ids?: unknown; at?: unknown };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const ids = Array.isArray(e.ids) ? e.ids.filter((n): n is number => Number.isInteger(n)) : [];
    const at = typeof e.at === 'string' ? e.at : '';
    if (e.kind === 'turn') open = { ids, at };
    else if (e.kind === 'done' && open) {
      last = { ids: open.ids, at };
      open = null;
    } else if (e.kind === 'up' || e.kind === 'agent') {
      // A restart ends whatever turn was open in the log.
      open = null;
    }
  }
  return { ids: open?.ids ?? null, since: open?.at ?? null, lastIds: last?.ids ?? null, lastAt: last?.at ?? null };
}

/** The last `bytes` of a file, starting at a line. Empty when the file is missing. */
export function tail(path: string, bytes = 64 * 1024): string {
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    fd = openSync(path, 'r');
    readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The tab icon: the hub's three dots (app/icon.svg). Served at /favicon.svg, so the page itself names no outside address. */
export const FAVICON = '<svg xmlns="http' + '://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#16233f"/>'
  + '<circle cx="32" cy="20.5" r="9" fill="#f0883e"/><circle cx="19" cy="43" r="9" fill="#c792ea"/><circle cx="45" cy="43" r="9" fill="#4fb3ff"/></svg>';

export const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Google supervisor · Trialog</title><link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
body{font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:20px 24px;color:#e6e8ee;background:#0f1115;color-scheme:dark}
main{max-width:980px;margin:0 auto}a{color:#4fb3ff}
header{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 16px;margin:0 0 12px}
h1{font-size:24px;font-weight:700;margin:0}header span{color:#8b91a0;font-size:14px}#hub{margin-left:auto;font-size:14px}
.sub{color:#8b91a0;margin:0 0 16px}b{color:#e6e8ee}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:#262a33;padding:1px 5px;border-radius:4px}
table{border-collapse:separate;border-spacing:0;width:100%;background:#171a21;border:1px solid #262a33;border-radius:10px}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid #262a33;vertical-align:top}tbody tr:last-child td{border-bottom:0}
th{font-weight:600;color:#8b91a0;font-size:13px}
.up{color:#3fb950}.working{color:#f0883e}.restarting,.starting{color:#d29922}.stopped{color:#8b91a0}
button{font:inherit;font-size:13px;padding:3px 9px;margin:0 4px 4px 0;border:1px solid #262a33;border-radius:6px;background:#171a21;color:#e6e8ee;cursor:pointer}
button:hover{border-color:#4fb3ff}#keyform{margin:0 0 18px}#keyin{font:inherit;padding:4px 8px;border:1px solid #262a33;border-radius:6px;background:#171a21;color:#e6e8ee;max-width:100%}
.bar{height:6px;background:#262a33;border-radius:3px;margin:6px 0 18px}
.bar>div{height:6px;border-radius:3px;background:#4fb3ff}.err{color:#f85149}
#quota{margin:0 0 18px}.q{margin:0 0 2px}.q+.bar{margin:4px 0 10px}.bar>div.low{background:#f85149}.advice{color:#d29922;margin:0}
#ver{margin:0 0 4px}#ver button{margin:0 0 0 6px}
</style></head><body><main>
<header><h1>Google supervisor</h1><span>Seats on this Mac</span><a id="hub" rel="noreferrer" hidden>← Hub</a></header>
<p class="sub" id="ver"></p><p class="sub" id="sum">loading…</p><div class="bar"><div id="fill" style="width:0"></div></div>
<form id="keyform" hidden><label for="keyin">Paste the page address, or only its key:</label><br>
<input id="keyin" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" size="72"> <button type="submit">Open</button>
<p class="sub err" id="keyerr"></p></form>
<div id="quota"></div>
<table><thead><tr><th>Seat</th><th>State</th><th>Job now</th><th>Runs today</th><th></th></tr></thead><tbody id="rows"></tbody></table>
<p class="sub" id="msg"></p>
</main><script>
// The key comes from ?k=, else from this page's own storage (scoped to this address and port).
// It is saved only after /status accepted it, so a bad ?k= never replaces a good saved key.
const STORE = 'trialogSupervisorKey';
const fromUrl = new URLSearchParams(location.search).get('k') || '';
let saved = '';
try { saved = localStorage.getItem(STORE) || ''; } catch (e) { /* a private window: no storage */ }
const key = fromUrl || saved;
const H = { 'X-Page-Key': key };
const OPEN = 'The supervisor writes the address to page.url in its state folder on this Mac. Paste it below, then bookmark the page.';
const needKey = (why) => {
  document.getElementById('sum').innerHTML = '<span class="err">' + why + '</span> ' + OPEN;
  document.getElementById('keyform').hidden = false;
};
// The key out of whatever was pasted: the address from page.url, «?k=…», «k=…» or the bare key, with
// spaces or quotes around it. It is the one run of exactly 48 hex characters; none, or two, is refused.
function keyFrom(text) {
  const runs = String(text).toLowerCase().match(/[0-9a-f]+/g) || [];
  const keys = runs.filter((r) => r.length === 48);
  return keys.length === 1 ? keys[0] : '';
}
document.getElementById('keyform').addEventListener('submit', (e) => {
  e.preventDefault();
  const k = keyFrom(document.getElementById('keyin').value);
  if (!k) {
    const n = document.getElementById('keyin').value.trim().length;
    document.getElementById('keyerr').textContent = 'No page key in that (' + n + ' characters pasted). The key is the 48 characters after «?k=» in the page address, 0-9 and a-f. It is not your hub token.';
    // Whatever it was (a hub token, say) does not stay on screen for a screenshot.
    document.getElementById('keyin').value = '';
    return;
  }
  location.assign('/?k=' + k);
});
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const hm = (iso) => iso ? new Date(iso).toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
const pad = (n) => String(n).padStart(2, '0');
// «11:21» for today, «08.12. 07:17» for another day; the time is shown as the agent printed it.
function refresh(text) {
  if (!text) return '';
  const now = new Date();
  const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  const day = text.slice(0, 10), time = text.slice(11, 16);
  return ' · refreshes ' + (day === today ? time : day.slice(8, 10) + '.' + day.slice(5, 7) + '. ' + time);
}
function quota(s) {
  const q = s.quota;
  const failed = s.quotaError ? '<p class="sub err">quota: last read failed (' + esc(s.quotaError) + ')</p>' : '';
  if (!q || !q.rows.length) return s.quotaError ? failed : '<p class="sub">quota: unknown</p>';
  const mine = q.rows.filter((r) => r.group === q.rows[0].group);
  const bars = ['five-hour', 'weekly'].map((limit) => mine.find((r) => r.limit === limit)).filter(Boolean).map((r) => {
    const left = Math.max(0, Math.min(100, Number(r.remaining) || 0));
    return '<p class="q"><b>' + (r.limit === 'weekly' ? 'Weekly limit' : 'Five-hour limit') + '</b> · ' + left + ' % left' + esc(refresh(r.refreshes)) + '</p>'
      + '<div class="bar"><div' + (left < 20 ? ' class="low"' : '') + ' style="width:' + left + '%"></div></div>';
  }).join('');
  return '<p class="sub">Quota · ' + esc(mine[0].group) + ' · read ' + hm(q.at) + '</p>' + bars
    + (q.advice ? '<p class="advice">' + esc(q.advice) + '</p>' : '') + failed;
}
// The version line. «moving» is the commit an accepted update is going to, until /status reports it.
const FULL = /^[0-9a-f]{40}$/;
let ver = null, moving = '', movingSince = 0;
function version(v) {
  ver = v || null;
  if (moving && v && v.current && v.current.sha === moving) {
    moving = '';
    document.getElementById('msg').textContent = 'Updated to ' + (v.name || v.current.sha.slice(0, 7)) + '.';
  }
  if (moving) return restarting();
  if (!v || !v.current) return 'Version: unknown';
  // The name people say first («Trialog v0.3 · build 302 · PR 300», as in the hub's footer), the commit id last.
  let line = v.name
    ? '<b>' + esc(v.name) + '</b> · ' + esc(bare(v.current.subject)) + ' · <code>' + esc(v.current.sha.slice(0, 7)) + '</code>'
    : 'Version: <code>' + esc(v.current.sha.slice(0, 7)) + '</code> · ' + esc(v.current.subject);
  if (!v.enabled) return line;
  if (v.error) line += ' · <span class="err">update check failed (' + esc(v.error) + ')</span>';
  else if (v.diverged) line += ' · <span class="err">this checkout is not on the history of ' + esc(v.branch) + ': no update offered</span>';
  else if (v.behind > 0 && v.latest && FULL.test(v.latest.sha)) line += ' · <b>' + Number(v.behind) + ' newer on ' + esc(v.branch) + ':</b> ' + (v.latestName ? esc(v.latestName) + ' · ' + esc(bare(v.latest.subject)) : esc(v.latest.subject)) + ' <button onclick="update()">Update</button>';
  else if (v.checkedAt) line += ' · up to date, checked ' + hm(v.checkedAt);
  return line + ' <button onclick="check()">Check now</button>';
}
// A squash merge's subject without its «(#300)»: the name beside it says «PR 300» already.
function bare(subject) { return String(subject).replace(/\\s*\\(#\\d+\\)\\s*$/, ''); }
function restarting() {
  const late = Date.now() - movingSince > 45000;
  return 'Updating to <code>' + esc(moving.slice(0, 7)) + '</code>: restarting…'
    + (late ? ' <span class="err">No answer from the new version yet. If the supervisor was started by hand and not as a service, restart the supervisor by hand.</span>' : '');
}
async function check() {
  document.getElementById('msg').textContent = 'Checking for a newer version…';
  const r = await fetch('/update/check', { method: 'POST', headers: H });
  document.getElementById('msg').textContent = r.ok ? 'Checked.' : 'Check refused (' + r.status + ').';
  load();
}
async function update() {
  const sha = ver && ver.latest ? String(ver.latest.sha) : '';
  if (!FULL.test(sha)) return;
  if (!confirm('Update the seats to ' + (ver.latestName || sha.slice(0, 7)) + ' and restart them?')) return;
  const send = (force) => fetch('/update/apply', { method: 'POST', headers: H, body: JSON.stringify(force ? { sha: sha, force: true } : { sha: sha }) });
  let r = await send(false);
  let b = await r.json().catch(() => ({}));
  if (r.status === 409 && b.seat) {
    if (!confirm(b.seat + ' is in the middle of a turn. Update anyway and cut that turn off?')) return;
    r = await send(true);
    b = await r.json().catch(() => ({}));
  }
  if (!r.ok) { document.getElementById('msg').textContent = 'Update refused: ' + (b.error || r.status) + '.'; load(); return; }
  moving = sha; movingSince = Date.now();
  document.getElementById('msg').textContent = '';
  document.getElementById('ver').innerHTML = restarting();
}
async function act(name, what) {
  const r = await fetch('/seats/' + encodeURIComponent(name) + '/' + what, { method: 'POST', headers: H });
  document.getElementById('msg').textContent = r.ok ? name + ': ' + what + ' sent' : name + ': ' + what + ' refused (' + r.status + ')';
  load();
}
async function load() {
  if (!key) { needKey('This browser has no page key yet.'); return; }
  let r;
  try { r = await fetch('/status', { headers: H }); } catch (e) {
    // No answer: expected for some seconds after an update, while the service starts again.
    if (moving) document.getElementById('ver').innerHTML = restarting();
    return;
  }
  if (r.status === 403 && !fromUrl && saved) {
    saved = '';
    try { localStorage.removeItem(STORE); } catch (e) { /* no storage */ }
  }
  if (r.status === 403) { needKey(fromUrl ? 'The key in this address is not the current one: an address from before the key was renewed stops working.' : 'The key this browser remembered is no longer the current one.'); return; }
  if (!r.ok && moving) { document.getElementById('ver').innerHTML = restarting(); return; }
  if (!r.ok) { document.getElementById('sum').innerHTML = '<span class="err">The supervisor did not answer as expected (' + r.status + ').</span>'; return; }
  document.getElementById('keyform').hidden = true;
  if (key !== saved) {
    saved = key;
    try { localStorage.setItem(STORE, key); } catch (e) { /* no storage */ }
  }
  const s = await r.json();
  // «← Hub», as on the Roadmap: the hub this supervisor's seats talk to, from its config.
  const hub = document.getElementById('hub');
  if (typeof s.hub === 'string' && /^https?:\\/\\//.test(s.hub)) { hub.href = s.hub; hub.hidden = false; } else hub.hidden = true;
  document.getElementById('sum').textContent = 'All seats: ' + s.used + ' of ' + s.cap + ' runs today' + (s.chf > 0 ? ' · ≈ CHF ' + s.chf.toFixed(2) : '') + ' · day ' + s.day;
  document.getElementById('fill').style.width = Math.min(100, s.cap ? 100 * s.used / s.cap : 0) + '%';
  document.getElementById('ver').innerHTML = version(s.version);
  document.getElementById('quota').innerHTML = quota(s);
  document.getElementById('rows').innerHTML = s.seats.map((x) => {
    const state = x.job.ids ? 'working' : x.state;
    const job = x.job.ids ? 'turn on #' + x.job.ids.join(', #') + ' since ' + hm(x.job.since)
      : x.job.lastIds ? '<span class="stopped">last: #' + x.job.lastIds.join(', #') + ' at ' + hm(x.job.lastAt) + '</span>' : '–';
    const name = esc(x.name);
    return '<tr><td><b>' + name + '</b><br><span class="stopped">' + esc(x.model) + '</span></td>'
      + '<td class="' + state + '">' + state + (x.restarts ? '<br><span class="stopped">' + x.restarts + ' restarts</span>' : '') + '</td>'
      + '<td>' + job + '</td><td>' + x.runsToday + ' / ' + x.runsPerDay + '</td><td>'
      + (x.state === 'stopped' ? '' : '<button onclick="act(\\'' + name + '\\',\\'stop\\')">Stop</button>')
      + '<button onclick="act(\\'' + name + '\\',\\'restart\\')">Restart</button>'
      + (x.job.ids ? '<button onclick="act(\\'' + name + '\\',\\'cancel\\')">Cancel turn</button>' : '')
      + (x.consoleUrl ? '<button onclick="window.open(\\'' + esc(x.consoleUrl) + '\\',\\'_blank\\',\\'noopener\\')">Open console</button>' : '')
      + '</td></tr>';
  }).join('');
}
load(); setInterval(load, 3000);
</script></body></html>`;
