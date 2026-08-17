import type { StartCoreOptions } from '../composition/root.js';

type IsolatedAgentProbeKey =
  | 'codexProbe'
  | 'codexPluginProbe'
  | 'claudeCodeProbe'
  | 'claudeCodeHookProbe'
  | 'openCodeProbe'
  | 'openCodePluginProbe'
  | 'hermesProbe'
  | 'hermesPluginProbe'
  | 'clineProbe'
  | 'clinePluginProbe'
  | 'openClawProbe'
  | 'openClawPluginProbe';

type IsolatedAgentProbes = {
  readonly [Key in IsolatedAgentProbeKey]: NonNullable<StartCoreOptions[Key]>;
};

export const ISOLATED_AGENT_PROBES: IsolatedAgentProbes;
