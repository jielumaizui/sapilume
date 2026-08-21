import { join } from 'node:path';
import type { OpenCodePluginProbe, OpenCodePluginStatus } from './opencode-observation.js';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import {
  isOpenCodePluginExpectationAbsolute,
  openCodePluginDefinitionDigest,
  openCodePluginSource,
  type OpenCodePluginExpectation,
  OPENCODE_PLUGIN_FILENAME,
} from './opencode-plugin-definition.js';
import { defaultOpenCodePluginDir } from './opencode-paths.js';

/** Read-only probe for the exact global plugin entry owned by this adapter. */
export class FileOpenCodePluginProbe implements OpenCodePluginProbe {
  constructor(
    private readonly pluginDir: string = defaultOpenCodePluginDir(),
    private readonly expectation?: OpenCodePluginExpectation,
  ) {}

  probeOpenCodePlugin(): Promise<OpenCodePluginStatus> {
    try {
      if (this.expectation === undefined || !isOpenCodePluginExpectationAbsolute(this.expectation)) {
        return Promise.resolve({
          configured: false,
          definitionDigest: null,
          error: 'Plugin expectation requires absolute runtime paths',
        });
      }
      const pluginPath = join(this.pluginDir, OPENCODE_PLUGIN_FILENAME);
      let source: string;
      try {
        source = readUtf8RegularFileNoFollow(pluginPath, 64 * 1024).content;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return Promise.resolve({ configured: false, definitionDigest: null, error: null });
        }
        throw error;
      }
      const configured = source === openCodePluginSource(this.expectation);
      if (!configured) {
        return Promise.resolve({ configured: false, definitionDigest: null, error: null });
      }
      let installationId: string;
      try {
        installationId = readUtf8RegularFileNoFollow(this.expectation.installationIdPath, 256).content.trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return Promise.resolve({
            configured: false,
            definitionDigest: null,
            error: 'Sapilume OpenCode installation identity is missing',
          });
        }
        throw error;
      }
      if (installationId !== this.expectation.installationId) {
        return Promise.resolve({
          configured: false,
          definitionDigest: null,
          error: 'Sapilume OpenCode installation identity differs from this data directory',
        });
      }
      return Promise.resolve({
        configured: true,
        definitionDigest: openCodePluginDefinitionDigest(this.expectation),
        error: null,
      });
    } catch (error) {
      return Promise.resolve({
        configured: false,
        definitionDigest: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
