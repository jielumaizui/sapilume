import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runtimeNodeRelativePath, toolchainDirectoryName } from './node-toolchain-contract.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function requirePublishedNodeRuntime() {
  const toolchainRoot = realpathSync.native(join(
    REPO_ROOT,
    '.sapilume-toolchains',
    toolchainDirectoryName(process.platform, process.arch),
  ));
  const nodeExecutable = join(toolchainRoot, runtimeNodeRelativePath(process.platform));
  if (realpathSync.native(process.execPath) !== realpathSync.native(nodeExecutable)) {
    throw new Error('NODE_TOOLCHAIN_RUNTIME_FAILED: must be executed by the published Node runtime, never a system or PATH runtime');
  }
  return { nodeExecutable, toolchainRoot };
}
