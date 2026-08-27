import { resolve } from 'node:path';
import type { OpenClawPluginProbe, OpenClawPluginStatus } from './openclaw-observation.js';
import type { OpenClawPluginExpectation } from './openclaw-plugin-definition.js';
import { openClawPluginDefinitionDigest } from './openclaw-plugin-definition.js';
import { OpenClawPluginInstaller } from './openclaw-plugin-installer.js';
import { queryWindowsOpenClawPluginState, type WindowsOpenClawCommandOptions, windowsOpenClawPluginStateError } from './windows-openclaw-plugin-observation.js';

/** Windows observes the complete public plugin/config state through one owner. */
export class WindowsOpenClawPluginProbe implements OpenClawPluginProbe {
  constructor(
    private readonly expectation: OpenClawPluginExpectation,
    private readonly options: WindowsOpenClawCommandOptions = {},
  ) {}

  async probeOpenClawPlugin(): Promise<OpenClawPluginStatus> {
    try {
      const files = new OpenClawPluginInstaller(this.expectation, this.options);
      if (!files.queryPluginRoot() || !files.queryInstallationIdentity()) return { configured: false, definitionDigest: null, error: null };
      const state = await queryWindowsOpenClawPluginState(resolve(this.expectation.installationIdPath, '..'), this.options);
      if (!state.registered) return { configured: false, definitionDigest: null, error: null };
      const error = windowsOpenClawPluginStateError(state);
      if (error !== null) return { configured: false, definitionDigest: null, error };
      return { configured: true, definitionDigest: openClawPluginDefinitionDigest(this.expectation), error: null };
    } catch (error) {
      return { configured: false, definitionDigest: null, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
