import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

export const OPENCODE_PLUGIN_FILENAME = 'sapilume.ts';
export const SAPILUME_OPENCODE_PLUGIN_HEADER = '// Sapilume-owned OpenCode plugin entry';

export interface OpenCodePluginExpectation {
  readonly bridgePluginPath: string;
  readonly dataDir: string;
  readonly installationIdPath: string;
  readonly installationId: string;
}

/** The one owned host entry point; OpenCode discovers this file in its documented global plugin directory. */
export function openCodePluginSource(expectation: OpenCodePluginExpectation): string {
  return [
    SAPILUME_OPENCODE_PLUGIN_HEADER,
    `import { createSapilumeOpenCodePlugin } from ${JSON.stringify(pathToFileURL(expectation.bridgePluginPath).href)};`,
    `export default createSapilumeOpenCodePlugin({ bridgeEnvironment: ${JSON.stringify({
      dataDir: expectation.dataDir,
      installationIdPath: expectation.installationIdPath,
    })} });`,
    '',
  ].join('\n');
}

export function isOpenCodePluginExpectationAbsolute(expectation: OpenCodePluginExpectation): boolean {
  return (
    isAbsolute(expectation.bridgePluginPath) &&
    isAbsolute(expectation.dataDir) &&
    isAbsolute(expectation.installationIdPath) &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(expectation.installationId)
  );
}

/** A stable non-secret Agent instance identity, scoped to one Sapilume data directory. */
export function openCodeInstallationIdForDataDir(dataDir: string): string {
  const digest = createHash('sha256').update('sapilume-opencode-installation-v1\0').update(dataDir, 'utf8').digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

/** Ownership requires the complete generated entry, never a forgeable comment. */
export function isSapilumeOpenCodePluginSource(value: string, expectation: OpenCodePluginExpectation): boolean {
  return value === openCodePluginSource(expectation);
}

export function openCodePluginDefinitionDigest(expectation: OpenCodePluginExpectation): string {
  return `sha256:${createHash('sha256').update(openCodePluginSource(expectation), 'utf8').digest('hex')}`;
}
