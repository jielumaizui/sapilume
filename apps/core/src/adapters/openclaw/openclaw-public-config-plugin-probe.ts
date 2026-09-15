import { resolve } from 'node:path';
import type { OpenClawPluginProbe, OpenClawPluginStatus } from './openclaw-observation.js';
import type { OpenClawPluginExpectation } from './openclaw-plugin-definition.js';
import { openClawPluginDefinitionDigest } from './openclaw-plugin-definition.js';
import { OpenClawPluginRootInstaller } from './openclaw-plugin-root-installer.js';
import {
  queryOpenClawPublicConfigPluginState,
  type OpenClawPublicConfigCommandOptions,
  openClawPublicConfigPluginStateError,
} from './openclaw-public-config-plugin-observation.js';

/** Observes the complete public plugin/config state through one owner on every supported native platform. */
export class OpenClawPublicConfigPluginProbe implements OpenClawPluginProbe {
  constructor(
    private readonly expectation: OpenClawPluginExpectation,
    private readonly options: OpenClawPublicConfigCommandOptions = {},
  ) {}

  async probeOpenClawPlugin(): Promise<OpenClawPluginStatus> {
    try {
      const files = new OpenClawPluginRootInstaller(this.expectation);
      if (!files.queryPluginRoot() || !files.queryInstallationIdentity()) return { configured: false, definitionDigest: null, error: null };
      const state = await queryOpenClawPublicConfigPluginState(resolve(this.expectation.installationIdPath, '..'), this.options);
      if (!state.registered) return { configured: false, definitionDigest: null, error: null };
      const error = openClawPublicConfigPluginStateError(state);
      if (error !== null) return { configured: false, definitionDigest: null, error };
      return { configured: true, definitionDigest: openClawPluginDefinitionDigest(this.expectation), error: null };
    } catch (error) {
      return { configured: false, definitionDigest: null, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
