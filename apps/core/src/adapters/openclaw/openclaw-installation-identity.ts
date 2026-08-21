import { join } from 'node:path';
import { ConnectorPathRejected, readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { OPENCLAW_INSTALLATION_ID_FILENAME, OPENCLAW_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/openclaw-connector-extension-contract';

export {
  OPENCLAW_INSTALLATION_ID_FILENAME,
  OPENCLAW_INSTALLATION_ID_PATTERN,
} from '@sapilume/contracts/openclaw-connector-extension-contract';

/** Sapilume owns this non-secret identity; an OpenClaw profile is never identity. */
export function probeOpenClawInstallationId(pluginRoot: string): { value: string | null; error: string | null } {
  try {
    const value = readUtf8RegularFileNoFollow(join(pluginRoot, OPENCLAW_INSTALLATION_ID_FILENAME), 256).content.trim();
    if (value.length === 0) return { value: null, error: null };
    return OPENCLAW_INSTALLATION_ID_PATTERN.test(value) ? { value, error: null } : { value: null, error: 'Sapilume OpenClaw installation identity is invalid' };
  } catch (error) {
    if (error instanceof ConnectorPathRejected) {
      return {
        value: null,
        error:
          error.code === 'CONNECTOR_PATH_NOT_REGULAR_FILE'
            ? 'Sapilume OpenClaw installation identity is not a regular file'
            : 'Sapilume OpenClaw plugin root is not a real directory',
      };
    }
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { value: null, error: null }
      : { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}
