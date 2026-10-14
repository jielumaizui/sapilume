import { stableVersionAtLeast } from '../../support/stable-version.js';
import type { AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import { OPENCODE_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { NativePluginAgentAdapter, type NativePluginAgentAdapterDependencies } from '../agent-connector/native-plugin-agent-adapter.js';
import {
  OPENCODE_COMPATIBILITY_POLICY,
  OPENCODE_PLUGIN_NOT_PROBED,
  openCodeObservedState,
  openCodeProviderIntegration,
  type OpenCodePluginStatus,
  type OpenCodeProbeResult,
  type OpenCodeProbes,
} from './opencode-observation.js';

const ABSENT_SURFACE = { version: null, error: null } as const;
const failedDetection = (message: string): OpenCodeProbeResult => ({
  cli: { ...ABSENT_SURFACE, error: message },
  installationId: null,
  installationIdError: message,
});

export interface OpenCodeAgentAdapterDependencies extends NativePluginAgentAdapterDependencies {
  readonly probes: Partial<OpenCodeProbes>;
}

export class OpenCodeAgentAdapter extends NativePluginAgentAdapter {
  constructor(private readonly adapterDependencies: OpenCodeAgentAdapterDependencies) {
    super(adapterDependencies, { agentType: OPENCODE_AGENT_TYPE, surfaceId: 'tui' });
  }

  async observe(): Promise<AgentProviderObservation> {
    const [detection, plugin] = await Promise.all([
      this.probeInstallation(this.adapterDependencies.probes.installation),
      this.probePlugin(this.adapterDependencies.probes.plugin),
    ]);
    const observation: AgentProviderObservation = {
      usable:
        detection.installationIdError === null &&
        detection.cli.version !== null &&
        detection.cli.error === null &&
        (process.platform !== 'win32' || stableVersionAtLeast(detection.cli.version, OPENCODE_COMPATIBILITY_POLICY.minSupportedVersion)),
      installationId: detection.installationId,
      installationIdError: detection.installationIdError,
      definitionDigest: plugin.definitionDigest,
      integration: { kind: 'opencode-plugin', detection, plugin },
      connection: (link) => openCodeObservedState(detection, plugin, OPENCODE_COMPATIBILITY_POLICY, link),
    };
    openCodeProviderIntegration(observation);
    return observation;
  }

  private async probeInstallation(probe: OpenCodeProbes['installation'] | undefined): Promise<OpenCodeProbeResult> {
    try {
      return probe === undefined ? failedDetection('no installation probe registered for opencode') : await probe.probeOpenCode();
    } catch (error) {
      return failedDetection(error instanceof Error ? error.message : String(error));
    }
  }

  private async probePlugin(probe: OpenCodeProbes['plugin'] | undefined): Promise<OpenCodePluginStatus> {
    try {
      return probe === undefined ? { ...OPENCODE_PLUGIN_NOT_PROBED, error: 'no plugin probe registered for opencode' } : await probe.probeOpenCodePlugin();
    } catch (error) {
      return {
        ...OPENCODE_PLUGIN_NOT_PROBED,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
