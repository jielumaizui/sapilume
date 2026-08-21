import { join, resolve } from 'node:path';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const TOTAL_GATE_COMMANDS = Object.freeze([
  ['install', '--offline', '--frozen-lockfile'],
  ['build'],
  ['typecheck'],
  ['test'],
  ['test:coverage'],
  ['test:e2e'],
  ['test:performance'],
  ['test:p2-portable'],
  ['test:p2-lifecycle'],
  ['test:p2-restore'],
  ['test:p2-package'],
  ['test:p2-diagnostics'],
  ['check:p2-standing'],
  ['check:p1-global-invariants'],
  ['check:p2-platform-reliability'],
]);

try {
  if (process.argv.length !== 2) throw new Error('P2_06_LOCAL_GATE_FAILED: does not accept partial-gate arguments');
  const runtime = createP2GateRuntime({ repositoryRoot: ROOT, requireNativeHeaders: true,
    errorCode: 'P2_06_LOCAL_GATE_FAILED' });
  if (!runtime.checked(join(ROOT, 'scripts', 'check-node-runtime-version.mjs'))
    || !TOTAL_GATE_COMMANDS.every((command) => runtime.pnpm(...command))) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
