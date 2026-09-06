import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CLINE_PLUGIN_FILENAME = 'sapilume.js';
export const CLINE_SESSION_SHUTDOWN_HOOK_FILENAME = 'SessionShutdown.js';
export const SAPILUME_CLINE_PLUGIN_HEADER = '// Sapilume-owned Cline native plugin entry';

export interface ClinePluginExpectation {
  readonly bridgePluginPath: string;
  readonly dataDir: string;
  readonly installationIdPath: string;
  readonly installationId: string;
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

/** One public Cline plugin module. It has no state except the Core client held by its host process. */
export function clinePluginSource(expectation: ClinePluginExpectation): string {
  return [
    SAPILUME_CLINE_PLUGIN_HEADER,
    `import { createSapilumeClinePlugin } from ${quoted(pathToFileURL(expectation.bridgePluginPath).href)};`,
    [
      'export default createSapilumeClinePlugin({ bridgeEnvironment: { dataDir: ',
      quoted(expectation.dataDir),
      ', installationIdPath: ',
      quoted(expectation.installationIdPath),
      ' } });',
    ].join(''),
    '',
  ].join('\n');
}

/** Cline executes this documented hook at real session shutdown; it shares no transcript state with the plugin. */
export function clineSessionShutdownHookSource(expectation: ClinePluginExpectation): string {
  return [
    '// Sapilume-owned Cline SessionShutdown hook',
    `import { CLINE_SESSION_SHUTDOWN_PAYLOAD_MAX_BYTES, handleClineSessionShutdownPayload } from ${quoted(pathToFileURL(expectation.bridgePluginPath).href)};`,
    'let raw = "";',
    'let bytes = 0;',
    'let overflow = false;',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => {',
    '  const chunkBytes = Buffer.byteLength(chunk, "utf8");',
    '  if (overflow || bytes + chunkBytes > CLINE_SESSION_SHUTDOWN_PAYLOAD_MAX_BYTES) { overflow = true; raw = ""; return; }',
    '  bytes += chunkBytes;',
    '  raw += chunk;',
    '});',
    'process.stdin.on("end", async () => {',
    '  try {',
    '    if (overflow) { process.exitCode = 1; return; }',
    [
      '    const outcome = await handleClineSessionShutdownPayload(raw, { dataDir: ',
      quoted(expectation.dataDir),
      ', installationIdPath: ',
      quoted(expectation.installationIdPath),
      ', bridgeRequestId: () => "cline-session-shutdown" });',
    ].join(''),
    '    if (outcome !== "SESSION_ENDED") process.exitCode = 1;',
    '  } catch {',
    '    process.exitCode = 1;',
    '  }',
    '});',
    '',
  ].join('\n');
}

export function isClinePluginExpectationAbsolute(expectation: ClinePluginExpectation): boolean {
  return (
    isAbsolute(expectation.bridgePluginPath) &&
    isAbsolute(expectation.dataDir) &&
    isAbsolute(expectation.installationIdPath) &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(expectation.installationId)
  );
}

export function clineInstallationIdForDataDir(dataDir: string): string {
  const digest = createHash('sha256').update('sapilume-cline-installation-v1\0').update(dataDir, 'utf8').digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function clinePluginDefinitionDigest(expectation: ClinePluginExpectation): string {
  return `sha256:${createHash('sha256')
    .update(`${clinePluginSource(expectation)}\0${clineSessionShutdownHookSource(expectation)}`, 'utf8')
    .digest('hex')}`;
}
