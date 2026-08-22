import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import type { OpenClawPluginProbe, OpenClawPluginStatus } from './openclaw-observation.js';
import {
  OPENCLAW_PLUGIN_ENTRY_FILENAME,
  OPENCLAW_PLUGIN_ID,
  OPENCLAW_PLUGIN_MANIFEST_FILENAME,
  OPENCLAW_PLUGIN_PACKAGE_FILENAME,
  openClawPluginDefinitionDigest,
  openClawPluginEntrySource,
  openClawPluginManifestSource,
  openClawPluginPackageSource,
  isOpenClawPluginExpectationAbsolute,
  type OpenClawPluginExpectation,
} from './openclaw-plugin-definition.js';
import type { OpenClawCommandRunner } from './openclaw-cli.js';
import { processOpenClawCommandRunner } from './openclaw-cli.js';

function optionalFile(path: string, maxBytes: number): string | null {
  try {
    return readUtf8RegularFileNoFollow(path, maxBytes).content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function exactPath(value: unknown, expected: string, platform: NodeJS.Platform): boolean {
  if (typeof value !== 'string') return false;
  try {
    const actualPath = realpathSync.native(resolve(value));
    const expectedPath = realpathSync.native(resolve(expected));
    return platform === 'win32' ? actualPath.toLowerCase() === expectedPath.toLowerCase() : actualPath === expectedPath;
  } catch {
    return false;
  }
}

/** Combines exact Sapilume-owned files with the public OpenClaw inspect result. */
export class FileOpenClawPluginProbe implements OpenClawPluginProbe {
  constructor(
    private readonly expectation: OpenClawPluginExpectation,
    private readonly options: {
      readonly executable?: string;
      readonly environment?: NodeJS.ProcessEnv;
      readonly timeoutMs?: number;
      readonly runner?: OpenClawCommandRunner;
      readonly platform?: NodeJS.Platform;
    } = {},
  ) {}
  async probeOpenClawPlugin(): Promise<OpenClawPluginStatus> {
    try {
      if (!isOpenClawPluginExpectationAbsolute(this.expectation))
        return {
          configured: false,
          definitionDigest: null,
          error: 'OpenClaw plugin expectation requires absolute runtime paths',
        };
      const root = resolve(this.expectation.installationIdPath, '..');
      const files: readonly [string, string][] = [
        [OPENCLAW_PLUGIN_ENTRY_FILENAME, openClawPluginEntrySource(this.expectation)],
        [OPENCLAW_PLUGIN_PACKAGE_FILENAME, openClawPluginPackageSource()],
        [OPENCLAW_PLUGIN_MANIFEST_FILENAME, openClawPluginManifestSource()],
        [OPENCLAW_INSTALLATION_ID_FILENAME, `${this.expectation.installationId}\n`],
      ];
      for (const [name, expected] of files)
        if (optionalFile(join(root, name), 64 * 1024) !== expected) return { configured: false, definitionDigest: null, error: null };
      const result = await (this.options.runner ?? processOpenClawCommandRunner).run({
        executable: this.options.executable ?? 'openclaw',
        args: ['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json'],
        environment: this.options.environment ?? process.env,
        timeoutMs: this.options.timeoutMs ?? 15_000,
      });
      if (result.exitCode !== 0) return { configured: false, definitionDigest: null, error: null };
      const parsed: unknown = JSON.parse(result.stdout);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        return { configured: false, definitionDigest: null, error: 'OpenClaw plugin inspect output is invalid' };
      const record = parsed as Record<string, unknown>;
      const plugin = record['plugin'];
      const install = record['install'];
      if (typeof plugin !== 'object' || plugin === null || typeof install !== 'object' || install === null)
        return { configured: false, definitionDigest: null, error: 'OpenClaw plugin inspect output is incomplete' };
      const pluginRecord = plugin as Record<string, unknown>;
      const installRecord = install as Record<string, unknown>;
      const platform = this.options.platform ?? process.platform;
      if (
        pluginRecord['id'] !== OPENCLAW_PLUGIN_ID ||
        !exactPath(pluginRecord['rootDir'], root, platform) ||
        !exactPath(installRecord['installPath'], root, platform)
      )
        return {
          configured: false,
          definitionDigest: null,
          error: 'OpenClaw registered plugin does not point to Sapilume-owned root',
        };
      return { configured: true, definitionDigest: openClawPluginDefinitionDigest(this.expectation), error: null };
    } catch (error) {
      return {
        configured: false,
        definitionDigest: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
