import { join } from 'node:path';
import {
  assertNonSymlinkDirectory,
  ConnectorPathRejected,
  readUtf8RegularFileNoFollow,
} from '@sapilume/agent-connector-bridge/safe-files';
import {
  CLAUDE_CODE_INSTALLATION_ID_FILENAME,
  CLAUDE_CODE_INSTALLATION_ID_PATTERN,
} from '@sapilume/contracts/claude-code-connector-extension-contract';

export {
  CLAUDE_CODE_INSTALLATION_ID_FILENAME,
  CLAUDE_CODE_INSTALLATION_ID_PATTERN,
} from '@sapilume/contracts/claude-code-connector-extension-contract';

/**
 * The Hook installer creates this Sapilume-owned file in the configured
 * Claude directory. It is a stable binding identity, never a session ID or
 * a value inferred from a path.
 */
export function probeClaudeCodeInstallationId(
  claudeDir: string,
): { value: string | null; error: string | null } {
  try {
    assertNonSymlinkDirectory(claudeDir);
    const path = join(claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME);
    const value = readUtf8RegularFileNoFollow(path, 256).content.trim();
    if (value.length === 0) return { value: null, error: null };
    return CLAUDE_CODE_INSTALLATION_ID_PATTERN.test(value)
      ? { value, error: null }
      : { value: null, error: 'Sapilume Claude Code installation identity is invalid' };
  } catch (error) {
    if (error instanceof ConnectorPathRejected) {
      return error.code === 'CONNECTOR_PATH_NOT_REGULAR_FILE'
        ? { value: null, error: 'Sapilume Claude Code installation identity is not a regular file' }
        : { value: null, error: 'Sapilume Claude Code configuration directory is not a real directory' };
    }
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { value: null, error: null }
      : { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}
