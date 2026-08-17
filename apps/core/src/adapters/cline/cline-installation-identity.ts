import { join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import {
  CLINE_INSTALLATION_ID_FILENAME,
  CLINE_INSTALLATION_ID_PATTERN,
} from '@sapilume/contracts/cline-connector-extension-contract';

export { CLINE_INSTALLATION_ID_FILENAME, CLINE_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/cline-connector-extension-contract';

/** The installer owns this non-secret identity; a Cline profile path is never an identity. */
export function probeClineInstallationId(pluginDir: string): { value: string | null; error: string | null } {
  try {
    const value = readUtf8RegularFileNoFollow(join(pluginDir, CLINE_INSTALLATION_ID_FILENAME), 4 * 1024).content.trim();
    return CLINE_INSTALLATION_ID_PATTERN.test(value)
      ? { value, error: null }
      : { value: null, error: 'Cline installation identity is invalid' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { value: null, error: null };
    return { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}
