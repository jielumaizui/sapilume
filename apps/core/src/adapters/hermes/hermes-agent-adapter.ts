import { stableVersionAtLeast } from '../../support/stable-version.js';
import type { AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import { HERMES_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { NativePluginAgentAdapter, type NativePluginAgentAdapterDependencies } from '../agent-connector/native-plugin-agent-adapter.js';
import {
  HERMES_COMPATIBILITY_POLICY,
  HERMES_PLUGIN_NOT_PROBED,
  hermesObservedState,
  hermesProviderIntegration,
  type HermesPluginStatus,
  type HermesProbeResult,
  type HermesProbes,
} from './hermes-observation.js';

const ABSENT_SURFACE = { version: null, error: null } as const;
const failedDetection = (message: string): HermesProbeResult => ({
  cli: { ...ABSENT_SURFACE, error: message },
  installationId: null,
  installationIdError: message,
});

export interface HermesAgentAdapterDependencies extends NativePluginAgentAdapterDependencies {
  readonly probes: Partial<HermesProbes>;
}

export class HermesAgentAdapter extends NativePluginAgentAdapter {
  constructor(private readonly adapterDependencies: HermesAgentAdapterDependencies) {
    super(adapterDependencies, { agentType: HERMES_AGENT_TYPE, surfaceId: 'tui' });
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
        (process.platform !== 'win32' || stableVersionAtLeast(detection.cli.version, HERMES_COMPATIBILITY_POLICY.minSupportedVersion)),
      installationId: detection.installationId,
      installationIdError: detection.installationIdError,
      definitionDigest: plugin.definitionDigest,
      integration: { kind: 'hermes-native-plugin', detection, plugin },
      connection: (link) => hermesObservedState(detection, plugin, HERMES_COMPATIBILITY_POLICY, link),
    };
    hermesProviderIntegration(observation);
    return observation;
  }

  private async probeInstallation(probe: HermesProbes['installation'] | undefined): Promise<HermesProbeResult> {
    try {
      return probe === undefined ? failedDetection('no installation probe registered for hermes') : await probe.probeHermes();
    } catch (error) {
      return failedDetection(error instanceof Error ? error.message : String(error));
    }
  }

  private async probePlugin(probe: HermesProbes['plugin'] | undefined): Promise<HermesPluginStatus> {
    try {
      return probe === undefined ? { ...HERMES_PLUGIN_NOT_PROBED, error: 'no plugin probe registered for hermes' } : await probe.probeHermesPlugin();
    } catch (error) {
      return {
        ...HERMES_PLUGIN_NOT_PROBED,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
