import { stableVersionAtLeast } from '../../support/stable-version.js';
import type { AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import { OPENCLAW_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { NativePluginAgentAdapter, type NativePluginAgentAdapterDependencies } from '../agent-connector/native-plugin-agent-adapter.js';
import {
  OPENCLAW_COMPATIBILITY_POLICY,
  OPENCLAW_PLUGIN_NOT_PROBED,
  openClawObservedState,
  openClawProviderIntegration,
  type OpenClawPluginStatus,
  type OpenClawProbeResult,
  type OpenClawProbes,
} from './openclaw-observation.js';

const ABSENT_SURFACE = { version: null, error: null } as const;
const failedDetection = (message: string): OpenClawProbeResult => ({
  cli: { ...ABSENT_SURFACE, error: message },
  installationId: null,
  installationIdError: message,
});

export interface OpenClawAgentAdapterDependencies extends NativePluginAgentAdapterDependencies {
  readonly probes: Partial<OpenClawProbes>;
  readonly requireSupportedVersionForDefaultPreference: boolean;
}

export class OpenClawAgentAdapter extends NativePluginAgentAdapter {
  constructor(private readonly adapterDependencies: OpenClawAgentAdapterDependencies) {
    super(adapterDependencies, { agentType: OPENCLAW_AGENT_TYPE, surfaceId: 'im-gateway' });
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
        (!this.adapterDependencies.requireSupportedVersionForDefaultPreference ||
          stableVersionAtLeast(detection.cli.version, OPENCLAW_COMPATIBILITY_POLICY.minSupportedVersion)),
      installationId: detection.installationId,
      installationIdError: detection.installationIdError,
      definitionDigest: plugin.definitionDigest,
      integration: { kind: 'openclaw-native-plugin', detection, plugin },
      connection: (link) => openClawObservedState(detection, plugin, link),
    };
    openClawProviderIntegration(observation);
    return observation;
  }

  private async probeInstallation(probe: OpenClawProbes['installation'] | undefined): Promise<OpenClawProbeResult> {
    try {
      return probe === undefined ? failedDetection('no installation probe registered for openclaw') : await probe.probeOpenClaw();
    } catch (error) {
      return failedDetection(error instanceof Error ? error.message : String(error));
    }
  }

  private async probePlugin(probe: OpenClawProbes['plugin'] | undefined): Promise<OpenClawPluginStatus> {
    try {
      return probe === undefined ? { ...OPENCLAW_PLUGIN_NOT_PROBED, error: 'no plugin probe registered for openclaw' } : await probe.probeOpenClawPlugin();
    } catch (error) {
      return {
        ...OPENCLAW_PLUGIN_NOT_PROBED,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
