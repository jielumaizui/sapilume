import { join } from 'node:path';
import {
  ConnectorPathRejected,
  readUtf8RegularFileNoFollow,
} from '@sapilume/agent-connector-bridge/safe-files';
import {
  OPENCODE_INSTALLATION_ID_FILENAME,
  OPENCODE_INSTALLATION_ID_PATTERN,
} from '@sapilume/contracts/opencode-connector-extension-contract';

export {
  OPENCODE_INSTALLATION_ID_FILENAME,
  OPENCODE_INSTALLATION_ID_PATTERN,
} from '@sapilume/contracts/opencode-connector-extension-contract';

/** The plugin installer owns this value; it is never inferred from a path or session. */
export function probeOpenCodeInstallationId(pluginDir: string): { value: string | null; error: string | null } {
  try {
    const value = readUtf8RegularFileNoFollow(
      join(pluginDir, OPENCODE_INSTALLATION_ID_FILENAME),
      256,
    ).content.trim();
    if (value.length === 0) return { value: null, error: null };
    return OPENCODE_INSTALLATION_ID_PATTERN.test(value)
      ? { value, error: null }
      : { value: null, error: 'Sapilume OpenCode installation identity is invalid' };
  } catch (error) {
    if (error instanceof ConnectorPathRejected) {
      return error.code === 'CONNECTOR_PATH_NOT_REGULAR_FILE'
        ? { value: null, error: 'Sapilume OpenCode installation identity is not a regular file' }
        : { value: null, error: 'OpenCode plugin directory is not a real directory' };
    }
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { value: null, error: null }
      : { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}
