import { stableVersionAtLeast } from '../../support/stable-version.js';
import type { AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import { CLINE_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { NativePluginAgentAdapter, type NativePluginAgentAdapterDependencies } from '../agent-connector/native-plugin-agent-adapter.js';
import {
  CLINE_COMPATIBILITY_POLICY,
  CLINE_PLUGIN_NOT_PROBED,
  clineObservedState,
  clineProviderIntegration,
  type ClinePluginStatus,
  type ClineProbeResult,
  type ClineProbes,
} from './cline-observation.js';

const ABSENT_SURFACE = { version: null, error: null } as const;
const failedDetection = (message: string): ClineProbeResult => ({
  cli: { ...ABSENT_SURFACE, error: message },
  installationId: null,
  installationIdError: message,
});

export interface ClineAgentAdapterDependencies extends NativePluginAgentAdapterDependencies {
  readonly probes: Partial<ClineProbes>;
}

export class ClineAgentAdapter extends NativePluginAgentAdapter {
  constructor(private readonly adapterDependencies: ClineAgentAdapterDependencies) {
    super(adapterDependencies, { agentType: CLINE_AGENT_TYPE, surfaceId: 'tui' });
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
        stableVersionAtLeast(detection.cli.version, CLINE_COMPATIBILITY_POLICY.minSupportedVersion),
      installationId: detection.installationId,
      installationIdError: detection.installationIdError,
      definitionDigest: plugin.definitionDigest,
      integration: { kind: 'cline-native-plugin', detection, plugin },
      connection: (link) => clineObservedState(detection, plugin, CLINE_COMPATIBILITY_POLICY, link),
    };
    clineProviderIntegration(observation);
    return observation;
  }

  private async probeInstallation(probe: ClineProbes['installation'] | undefined): Promise<ClineProbeResult> {
    try {
      return probe === undefined ? failedDetection('no installation probe registered for cline') : await probe.probeCline();
    } catch (error) {
      return failedDetection(error instanceof Error ? error.message : String(error));
    }
  }

  private async probePlugin(probe: ClineProbes['plugin'] | undefined): Promise<ClinePluginStatus> {
    try {
      return probe === undefined ? { ...CLINE_PLUGIN_NOT_PROBED, error: 'no plugin probe registered for cline' } : await probe.probeClinePlugin();
    } catch (error) {
      return {
        ...CLINE_PLUGIN_NOT_PROBED,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
