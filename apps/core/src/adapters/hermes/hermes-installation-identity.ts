import { join } from 'node:path';
import {
  HERMES_INSTALLATION_ID_FILENAME,
  HERMES_INSTALLATION_ID_PATTERN,
} from '@sapilume/contracts/hermes-connector-extension-contract';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';

export { HERMES_INSTALLATION_ID_FILENAME, HERMES_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/hermes-connector-extension-contract';

export interface HermesInstallationIdentityProbe {
  readonly value: string | null;
  readonly error: string | null;
}

/** The generated native plugin owns this stable identifier; it is never inferred from a profile path. */
export function probeHermesInstallationId(pluginDir: string): HermesInstallationIdentityProbe {
  try {
    const value = readUtf8RegularFileNoFollow(join(pluginDir, HERMES_INSTALLATION_ID_FILENAME), 4 * 1024).content.trim();
    return HERMES_INSTALLATION_ID_PATTERN.test(value)
      ? { value, error: null }
      : { value: null, error: 'Hermes installation identity is invalid' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { value: null, error: null };
    return { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}
