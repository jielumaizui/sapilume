import { resolve } from 'node:path';

import { checkP2BuildReliabilityContract } from './check-p2-build-reliability-contract.mjs';
import { checkP2WindowsLauncherReliability } from './check-p2-windows-launcher-reliability.mjs';
import { createPlatformReliabilityCheckContext } from './p2-platform-reliability/check-context.mjs';
import { PLATFORM_RELIABILITY_OWNERS, PLATFORM_RELIABILITY_OWNER_SEQUENCE } from './p2-platform-reliability/owner-manifest.mjs';

function fail(message) {
  throw new Error(`P2_PLATFORM_RELIABILITY_CHECK_FAILED: ${message}`);
}

function repositoryRoot(argv) {
  if (argv.length === 0) return resolve(import.meta.dirname, '..');
  if (argv.length === 2 && argv[0] === '--root') return resolve(argv[1]);
  fail('usage: [--root <repository>]');
}

const root = repositoryRoot(process.argv.slice(2));
const ownerSequence = PLATFORM_RELIABILITY_OWNERS.map(({ id }) => id).join(',');
if (ownerSequence !== PLATFORM_RELIABILITY_OWNER_SEQUENCE) {
  fail(`platform reliability owner sequence drifted: ${ownerSequence}`);
}
const context = createPlatformReliabilityCheckContext(root, fail);
for (const owner of PLATFORM_RELIABILITY_OWNERS) owner.check(context);
checkP2BuildReliabilityContract(root, fail);
checkP2WindowsLauncherReliability(root, fail);
process.stdout.write('P2 platform reliability static check: PASS\n');
