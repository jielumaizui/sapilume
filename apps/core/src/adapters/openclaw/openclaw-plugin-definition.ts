import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

export const OPENCLAW_PLUGIN_ID = 'sapilume-openclaw';
export const OPENCLAW_HOOKS_PATH = `plugins.entries.${OPENCLAW_PLUGIN_ID}.hooks`;
export const OPENCLAW_PLUGIN_ENTRY_FILENAME = 'index.js';
export const OPENCLAW_PLUGIN_PACKAGE_FILENAME = 'package.json';
export const OPENCLAW_PLUGIN_MANIFEST_FILENAME = 'openclaw.plugin.json';
export const SAPILUME_OPENCLAW_PLUGIN_HEADER = '// Sapilume-owned OpenClaw native plugin entry';

export interface OpenClawPluginExpectation {
  readonly bridgePluginPath: string;
  readonly dataDir: string;
  readonly installationIdPath: string;
  readonly installationId: string;
}

function quoted(value: string): string {
  return JSON.stringify(value);
}
function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** One linked public package: no copied bridge runtime and no second plugin owner. */
export function openClawPluginEntrySource(expectation: OpenClawPluginExpectation): string {
  return [
    SAPILUME_OPENCLAW_PLUGIN_HEADER,
    'import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";',
    `import { createSapilumeOpenClawPlugin } from ${quoted(pathToFileURL(expectation.bridgePluginPath).href)};`,
    [
      'export default definePluginEntry(createSapilumeOpenClawPlugin({ bridgeEnvironment: { dataDir: ',
      quoted(expectation.dataDir),
      ', installationIdPath: ',
      quoted(expectation.installationIdPath),
      ' } }));',
    ].join(''),
    '',
  ].join('\n');
}

export function openClawPluginPackageSource(): string {
  return json({
    name: '@sapilume/openclaw-connector-extension',
    version: '1.0.0',
    private: true,
    type: 'module',
    openclaw: {
      extensions: ['./index.js'],
      compat: { pluginApi: '>=2026.3.24-beta.2', minGatewayVersion: '2026.3.24-beta.2' },
    },
  });
}

export function openClawPluginManifestSource(): string {
  return json({
    id: OPENCLAW_PLUGIN_ID,
    name: 'Sapilume OpenClaw',
    description: 'Delivers Sapilume Context and captures consented OpenClaw IM/Gateway turns.',
    activation: { onStartup: true },
    configSchema: { type: 'object', additionalProperties: false },
  });
}

export function isOpenClawPluginExpectationAbsolute(expectation: OpenClawPluginExpectation): boolean {
  return (
    isAbsolute(expectation.bridgePluginPath) &&
    isAbsolute(expectation.dataDir) &&
    isAbsolute(expectation.installationIdPath) &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(expectation.installationId)
  );
}

export function openClawInstallationIdForDataDir(dataDir: string): string {
  const digest = createHash('sha256').update('sapilume-openclaw-installation-v1\0').update(dataDir, 'utf8').digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function openClawPluginDefinitionDigest(expectation: OpenClawPluginExpectation): string {
  return `sha256:${createHash('sha256')
    .update(`${openClawPluginEntrySource(expectation)}\0${openClawPluginPackageSource()}\0${openClawPluginManifestSource()}`, 'utf8')
    .digest('hex')}`;
}
