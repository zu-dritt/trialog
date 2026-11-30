// One JSON object per line, the same events the console shows. `tail -f` on this file is the
// terminal view. The hub token is stripped from every line before it is written.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { redact } from './decide.ts';

export class Journal {
  private ready = false;
  private path: string | null;
  private secrets: readonly string[];

  constructor(path: string | null, secrets: readonly string[]) {
    this.path = path;
    this.secrets = secrets;
  }

  write(event: Record<string, unknown>): void {
    const line = redact(JSON.stringify({ at: new Date().toISOString(), ...event }), this.secrets);
    if (this.path) {
      try {
        if (!this.ready) {
          mkdirSync(dirname(this.path), { recursive: true });
          this.ready = true;
        }
        appendFileSync(this.path, `${line}\n`);
        return;
      } catch {
        /* stdout, still redacted */
      }
    }
    process.stdout.write(`${line}\n`);
  }
}
