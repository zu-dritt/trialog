// A stand-in for connectors/grok/main.ts under the seat supervisor's test. It prints the start
// lines the supervisor reads and serves a console whose /cancel ends the open turn in its log;
// a seat whose rooms include «crash» exits at once, and one whose rooms include «stubborn» ignores SIGTERM.
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const rooms = (process.env.GROK_ROOMS ?? '').split(',');
if (rooms.includes('crash')) {
  process.stderr.write('stand-in: crashing on purpose\n');
  process.exit(1);
}
const KEY = '0123456789abcdef';
const port = Number(process.env.GROK_CONSOLE_PORT);
const server = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/cancel' && req.headers['x-console-key'] === KEY) {
    appendFileSync(process.env.GROK_LOG, `${JSON.stringify({ at: new Date().toISOString(), kind: 'done', stop: 'cancelled' })}\n`);
    res.writeHead(204).end();
    return;
  }
  res.writeHead(403).end();
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`Grok connector is up.\nConsole: http://127.0.0.1:${port}/?k=${KEY}\n`);
});
process.on('SIGTERM', () => {
  if (!rooms.includes('stubborn')) process.exit(0);
});
