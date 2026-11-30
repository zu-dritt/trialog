// A stand-in for connectors/grok/main.ts under the seat supervisor's test. It prints the start
// lines the supervisor reads, then stays up; a seat whose rooms include «crash» exits at once.
const rooms = (process.env.GROK_ROOMS ?? '').split(',');
if (rooms.includes('crash')) {
  process.stderr.write('stand-in: crashing on purpose\n');
  process.exit(1);
}
process.stdout.write(`Grok connector is up.\nConsole: http://127.0.0.1:${process.env.GROK_CONSOLE_PORT}/?k=0123456789abcdef\n`);
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
