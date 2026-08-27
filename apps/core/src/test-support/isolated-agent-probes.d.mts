import type { StartCoreOptions } from '../composition/root.js';

type IsolatedAgentProbeKey = Extract<keyof StartCoreOptions, `${string}Probe`>;

type IsolatedAgentProbes = {
  readonly [Key in IsolatedAgentProbeKey]: NonNullable<StartCoreOptions[Key]>;
};

export const ISOLATED_AGENT_PROBES: IsolatedAgentProbes;
