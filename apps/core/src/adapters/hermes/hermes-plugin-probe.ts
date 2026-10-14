import { join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import {
  hermesPluginDefinitionDigest,
  hermesPluginEntrySource,
  hermesPluginManifestSource,
  isHermesPluginExpectationAbsolute,
  type HermesPluginExpectation,
  HERMES_PLUGIN_ENTRY_FILENAME,
  HERMES_PLUGIN_MANIFEST_FILENAME,
} from './hermes-plugin-definition.js';
import { ProcessHermesCliRunner, type HermesCliRunner } from './hermes-cli.js';
import { defaultHermesHome, defaultHermesPluginDir, HERMES_SAPILUME_PLUGIN_NAME } from './hermes-paths.js';
import type { HermesPluginProbe, HermesPluginStatus } from './hermes-observation.js';

export function enabledPluginNames(raw: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('Hermes enabled-plugin list is not JSON');
  }
  if (!Array.isArray(parsed)) throw new Error('Hermes enabled-plugin list is not an array');
  const names = parsed.flatMap((entry): string[] => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error('Hermes enabled-plugin entry is invalid');
    }
    const record = entry as Record<string, unknown>;
    if (
      typeof record['name'] !== 'string' ||
      record['status'] !== 'enabled' ||
      typeof record['version'] !== 'string' ||
      typeof record['description'] !== 'string' ||
      typeof record['source'] !== 'string' ||
      (record['removed'] !== undefined && record['removed'] !== null && typeof record['removed'] !== 'string')
    ) {
      throw new Error('Hermes enabled-plugin entry is invalid');
    }
    return record['removed'] ? [] : [record['name']];
  });
  return names;
}

/** Read-only proof that the exact native plugin is both present and enabled by Hermes itself. */
export class FileHermesPluginProbe implements HermesPluginProbe {
  constructor(
    private readonly pluginDir: string = defaultHermesPluginDir(),
    private readonly expectation?: HermesPluginExpectation,
    private readonly options: {
      readonly hermesHome?: string | undefined;
      readonly executable?: string | undefined;
      readonly runner?: HermesCliRunner | undefined;
      readonly timeoutMs?: number | undefined;
    } = {},
  ) {}

  async probeHermesPlugin(): Promise<HermesPluginStatus> {
    try {
      if (this.expectation === undefined || !isHermesPluginExpectationAbsolute(this.expectation)) {
        return {
          configured: false,
          definitionDigest: null,
          damaged: false,
          error: 'Hermes plugin expectation requires absolute runtime paths',
        };
      }
      const manifest = this.optionalFile(HERMES_PLUGIN_MANIFEST_FILENAME, 8 * 1024);
      const entry = this.optionalFile(HERMES_PLUGIN_ENTRY_FILENAME, 256 * 1024);
      const identity = this.optionalFile(HERMES_INSTALLATION_ID_FILENAME, 4 * 1024);
      if (manifest === null && entry === null && identity === null) {
        return { configured: false, definitionDigest: null, damaged: false, error: null };
      }
      if (
        manifest !== hermesPluginManifestSource() ||
        entry !== hermesPluginEntrySource(this.expectation) ||
        identity !== `${this.expectation.installationId}\n`
      ) {
        return { configured: false, definitionDigest: null, damaged: true, error: null };
      }
      const hermesHome = this.options.hermesHome ?? defaultHermesHome();
      const result = await (this.options.runner ?? new ProcessHermesCliRunner()).run({
        executable: this.options.executable ?? 'hermes',
        args: ['plugins', 'list', '--enabled', '--user', '--json'],
        hermesHome,
        timeoutMs: this.options.timeoutMs ?? 10_000,
      });
      if (result.error !== null) return { configured: false, definitionDigest: null, damaged: false, error: result.error.message };
      if (result.output === null) return { configured: false, definitionDigest: null, damaged: false, error: 'Hermes CLI was not found' };
      if (!enabledPluginNames(result.output).includes(HERMES_SAPILUME_PLUGIN_NAME)) {
        return { configured: false, definitionDigest: null, damaged: false, error: null };
      }
      return {
        configured: true,
        definitionDigest: hermesPluginDefinitionDigest(this.expectation),
        damaged: false,
        error: null,
      };
    } catch (error) {
      return {
        configured: false,
        definitionDigest: null,
        damaged: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private optionalFile(filename: string, maxBytes: number): string | null {
    try {
      return readUtf8RegularFileNoFollow(join(this.pluginDir, filename), maxBytes).content;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
}
