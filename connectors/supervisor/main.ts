// Starts the seat supervisor: node connectors/supervisor/main.ts <config.json>
// See connectors/supervisor/README.md. It prints no token: it never reads one.
import { readFileSync } from 'node:fs';
import { parseConfig } from './config.ts';
import { Supervisor } from './supervisor.ts';

const isMain = process.argv[1] && /(?:^|\/)supervisor\/main\.ts$/.test(process.argv[1]);

if (isMain) {
  const file = process.argv[2];
  if (!file) {
    process.stderr.write('usage: node connectors/supervisor/main.ts <config.json>\n');
    process.exit(2);
  }
  try {
    const cfg = parseConfig(JSON.parse(readFileSync(file, 'utf8')));
    const supervisor = new Supervisor(cfg, {
      // After the page's «Update»: the checkout has moved and the seats are stopped. launchd (KeepAlive) starts the new code.
      exit: (code) => {
        process.stdout.write('Updated: the checkout moved to the new commit. Exiting so the service manager starts it again; when started by hand, start it again by hand.\n');
        process.exit(code);
      },
    });
    const stop = () => void supervisor.stop().then(() => process.exit(0));
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    supervisor
      .start()
      .then(() => process.stdout.write(`Seat supervisor is up: ${cfg.seats.map((s) => s.name).join(', ')}; shared cap ${cfg.shared.runsPerDay} runs a day.\n`))
      .catch((e: Error) => {
        process.stderr.write(`${e.message}\n`);
        process.exit(1);
      });
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : 'Could not start.'}\n`);
    process.exit(1);
  }
}
