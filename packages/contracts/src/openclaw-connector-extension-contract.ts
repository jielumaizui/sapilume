import { join } from 'node:path';

/** Stable file written only by Sapilume's OpenClaw plugin installer. */
export const OPENCLAW_INSTALLATION_ID_FILENAME = '.sapilume-installation-id';

/** A generated, non-secret identity scoped to one Sapilume data directory. */
export const OPENCLAW_INSTALLATION_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

/** The one Sapilume-owned identity location shared by Core and the linked plugin. */
export function openClawInstallationIdPathForDataDir(dataDir: string): string {
  return join(dataDir, 'agent-extensions', 'openclaw', OPENCLAW_INSTALLATION_ID_FILENAME);
}
