import { dirname, join } from 'node:path';
import { defaultClinePluginDir } from '@sapilume/agent-connector-bridge/cline-profile-paths';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import type { ClinePluginProbe, ClinePluginStatus } from './cline-observation.js';
import {
  CLINE_PLUGIN_FILENAME,
  CLINE_SESSION_SHUTDOWN_HOOK_FILENAME,
  type ClinePluginExpectation,
  clinePluginDefinitionDigest,
  clinePluginSource,
  clineSessionShutdownHookSource,
  isClinePluginExpectationAbsolute,
} from './cline-plugin-definition.js';

/** Read-only proof of the complete, exact public plugin entry and identity. */
export class FileClinePluginProbe implements ClinePluginProbe {
  private readonly pluginDir: string;
  private readonly hookDir: string;
  constructor(
    pluginDir: string | undefined = undefined,
    private readonly expectation?: ClinePluginExpectation,
    hookDir: string | undefined = undefined,
    environment: NodeJS.ProcessEnv = process.env,
  ) {
    this.pluginDir = pluginDir ?? defaultClinePluginDir(environment);
    this.hookDir = hookDir ?? join(dirname(this.pluginDir), 'hooks');
  }
  async probeClinePlugin(): Promise<ClinePluginStatus> {
    try {
      if (this.expectation === undefined || !isClinePluginExpectationAbsolute(this.expectation))
        return {
          configured: false,
          definitionDigest: null,
          error: 'Cline plugin expectation requires absolute runtime paths',
        };
      let source: string;
      try {
        source = readUtf8RegularFileNoFollow(join(this.pluginDir, CLINE_PLUGIN_FILENAME), 64 * 1024).content;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { configured: false, definitionDigest: null, error: null };
        throw error;
      }
      if (source !== clinePluginSource(this.expectation)) return { configured: false, definitionDigest: null, error: null };
      let shutdownHook: string;
      try {
        shutdownHook = readUtf8RegularFileNoFollow(join(this.hookDir, CLINE_SESSION_SHUTDOWN_HOOK_FILENAME), 64 * 1024).content;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return { configured: false, definitionDigest: null, error: 'Sapilume Cline SessionShutdown hook is missing' };
        throw error;
      }
      if (shutdownHook !== clineSessionShutdownHookSource(this.expectation)) return { configured: false, definitionDigest: null, error: null };
      let identity: string;
      try {
        identity = readUtf8RegularFileNoFollow(join(this.pluginDir, CLINE_INSTALLATION_ID_FILENAME), 4 * 1024).content.trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return {
            configured: false,
            definitionDigest: null,
            error: 'Sapilume Cline installation identity is missing',
          };
        throw error;
      }
      if (identity !== this.expectation.installationId)
        return {
          configured: false,
          definitionDigest: null,
          error: 'Sapilume Cline installation identity differs from this data directory',
        };
      return { configured: true, definitionDigest: clinePluginDefinitionDigest(this.expectation), error: null };
    } catch (error) {
      return {
        configured: false,
        definitionDigest: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
