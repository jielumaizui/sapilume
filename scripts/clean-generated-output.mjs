import { lstatSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const allowedTargets = new Set([
  'apps/claude-code-connector/dist',
  'apps/workbuddy-connector/dist',
  'apps/cline-connector/dist',
  'apps/codex-connector/dist',
  'apps/control-center/dist',
  'apps/core/dist',
  'apps/hermes-connector/dist',
  'apps/openclaw-connector/dist',
  'apps/opencode-connector/dist',
  'packages/agent-connector-bridge/dist',
  'packages/contracts/dist',
]);

for (const relativeTarget of process.argv.slice(2)) {
  if (!allowedTargets.has(relativeTarget)) {
    throw new Error(`GENERATED_OUTPUT_TARGET_NOT_ALLOWED: ${relativeTarget}`);
  }
  const target = resolve(repositoryRoot, relativeTarget);
  let metadata;
  try {
    metadata = lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') continue;
    throw error;
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error(`GENERATED_OUTPUT_TARGET_INVALID: ${relativeTarget}`);
  }
  rmSync(target, { recursive: true });
}
