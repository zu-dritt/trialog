// The look the pages on this Mac share with the hub (app/globals.css): the supervisor's page and
// each seat's console wear the hub's dark colours and its tab icon, so they read as one product.

/** The hub's colours, as in app/globals.css. */
export const COLOURS = {
  bg: '#0f1115',
  panel: '#171a21',
  line: '#262a33',
  fg: '#e6e8ee',
  muted: '#8b91a0',
  accent: '#4fb3ff',
  ok: '#3fb950',
  bad: '#f85149',
  amber: '#d29922',
  orange: '#f0883e',
} as const;

const c = COLOURS;

/** The tab icon: the hub's three dots (app/icon.svg). Served at /favicon.svg, so a page names no outside address. */
export const FAVICON = '<svg xmlns="http' + '://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#16233f"/>'
  + '<circle cx="32" cy="20.5" r="9" fill="#f0883e"/><circle cx="19" cy="43" r="9" fill="#c792ea"/><circle cx="45" cy="43" r="9" fill="#4fb3ff"/></svg>';

/** Body, heading, links, code, buttons and the muted line: the rules both pages start from. */
export const BASE_CSS = `body{font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:20px 24px;color:${c.fg};background:${c.bg};color-scheme:dark}
main{max-width:980px;margin:0 auto}a{color:${c.accent}}
header{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 16px;margin:0 0 12px}
h1{font-size:24px;font-weight:700;margin:0}header span{color:${c.muted};font-size:14px}
.sub{color:${c.muted};margin:0 0 16px}b{color:${c.fg}}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:${c.line};padding:1px 5px;border-radius:4px}
button{font:inherit;font-size:13px;padding:3px 9px;margin:0 4px 4px 0;border:1px solid ${c.line};border-radius:6px;background:${c.panel};color:${c.fg};cursor:pointer}
button:hover{border-color:${c.accent}}.err{color:${c.bad}}`;
