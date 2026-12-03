// The real sandbox behind lib/run-check.ts: a Vercel Sandbox micro-VM (Firecracker, its own kernel).
// A function deployed on Vercel signs in to the sandbox service with the deployment's own short-lived
// OIDC token, so the hub holds no key for it. Nothing of the hub goes in: no environment, no token.
// Loaded only when a check runs; no test loads it (tests/run-check.test.ts mocks OpenBox).
import type { BoxNetwork, CheckBox, OpenBox } from './run-check';

/** The most output one step hands back to the hub. The scripts cut theirs inside the sandbox already. */
const STEP_OUTPUT_MAX = 64 * 1024;

export const openVercelBox: OpenBox = async ({ network, lifetimeMs }) => {
  const { Sandbox } = await import('@vercel/sandbox');
  // persistent: false, so stopping keeps no snapshot of a pull request's files.
  const sandbox = await Sandbox.create({ timeout: lifetimeMs, resources: { vcpus: 2 }, networkPolicy: network, persistent: false });
  const box: CheckBox = {
    async exec(script, args, { env, timeoutMs }) {
      const done = await sandbox.runCommand({ cmd: 'bash', args: ['-c', script, 'check', ...args], env, timeoutMs });
      const output = await done.output('both');
      return { exitCode: done.exitCode, output: output.length > STEP_OUTPUT_MAX ? output.slice(output.length - STEP_OUTPUT_MAX) : output };
    },
    async network(policy: BoxNetwork) {
      await sandbox.update({ networkPolicy: policy });
    },
    async remove() {
      // Stop first: the VM is gone even when the delete after it fails.
      let failed: unknown = null;
      try { await sandbox.stop(); } catch (e) { failed = e; }
      try { await sandbox.delete({ deleteOrphanSnapshots: true }); failed = null; } catch (e) { failed = failed ?? e; }
      if (failed) throw failed;
    },
  };
  return box;
};
