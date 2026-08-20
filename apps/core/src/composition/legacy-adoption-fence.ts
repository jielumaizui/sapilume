import { join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';

export const LEGACY_ADOPTION_FENCE_FILENAME = '.sapilume-legacy-adoption-fence';

export class LegacyAdoptionFenced extends Error {
  readonly code = 'LEGACY_ADOPTION_FENCED';
  constructor(readonly dataDir: string) {
    super(`Sapilume legacy installation is fenced for lifecycle adoption at ${dataDir}`);
    this.name = 'LegacyAdoptionFenced';
  }
}

/** Legacy entrypoints must call this before acquiring a legacy lock or mutating state. */
export function assertLegacyAdoptionFenceAbsent(dataDir: string): void {
  try {
    readUtf8RegularFileNoFollow(join(dataDir, LEGACY_ADOPTION_FENCE_FILENAME), 16 * 1024);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    if (error instanceof Error && error.name === 'ConnectorPathRejected') throw error;
  }
  throw new LegacyAdoptionFenced(dataDir);
}
