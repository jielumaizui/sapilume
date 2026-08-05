/**
 * Typed configuration registry (F0-01 subset).
 *
 * Every tunable records unit, owner, default source and who may adjust it.
 * Values must not be re-declared as magic numbers elsewhere; defaults are
 * frozen by the owning slice after measurement (implementation plan §11),
 * never inherited from Mnemos.
 */
export interface ConfigEntry<T> {
  readonly value: T;
  readonly unit: string;
  readonly owner: string;
  readonly defaultSource: string;
  readonly adjustableBy: string;
}

function entry<T>(definition: ConfigEntry<T>): ConfigEntry<T> {
  return definition;
}

export const config = {
  controlCenterDefaultPort: entry({
    value: 23117,
    unit: 'tcp-port',
    owner: 'platform',
    defaultSource: 'F0-01 fixed default; first run probes upward when occupied',
    adjustableBy: 'installer slice',
  }),
  controlCenterPortProbeLimit: entry({
    value: 20,
    unit: 'ports',
    owner: 'platform',
    defaultSource: 'F0-01 bound on first-run probing; persisted ports never probe',
    adjustableBy: 'installer slice',
  }),
  controlCenterOpenTimeoutMs: entry({
    value: 2000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-01 bounded wait for the local core launcher handoff',
    adjustableBy: 'owning slice after measurement',
  }),
  coreInstanceLockPublicationGraceMs: entry({
    value: 5000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-01 bounded owner-file publication grace period',
    adjustableBy: 'owning slice after measurement',
  }),
  sqliteBusyTimeoutMs: entry({
    value: 5000,
    unit: 'ms',
    owner: 'sqlite-adapter',
    defaultSource: 'F0-01 conservative default pending plan §11 measurement',
    adjustableBy: 'owning slice after measurement',
  }),
  webSessionTtlMs: entry({
    value: 30 * 24 * 60 * 60 * 1000,
    unit: 'ms',
    owner: 'core-application',
    defaultSource: 'F0-01 conservative default for a local browser session',
    adjustableBy: 'owning slice',
  }),
  webSessionOpenTicketTtlMs: entry({
    value: 30_000,
    unit: 'ms',
    owner: 'core-application',
    defaultSource: 'F0-01 bounded handoff from local launcher to browser',
    adjustableBy: 'owning slice',
  }),
  webSessionCookieName: entry({
    value: 'sapilume_session',
    unit: 'cookie-name',
    owner: 'core-application',
    defaultSource: 'F0-01 product cookie name',
    adjustableBy: 'not user adjustable',
  }),
  codexProbeTimeoutMs: entry({
    value: 3000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-03 conservative bound for read-only Codex CLI/bundle probes',
    adjustableBy: 'owning slice after measurement',
  }),
  inboxMaxPendingEvents: entry({
    value: 1000,
    unit: 'events',
    owner: 'local-agent-gateway',
    defaultSource: 'F0-07 bound: ~2KB typical prompt × offline window; p95 measured at F0-12',
    adjustableBy: 'owning slice after measurement',
  }),
  inboxMaxPendingPayloadBytes: entry({
    value: 32 * 1024 * 1024,
    unit: 'bytes',
    owner: 'local-agent-gateway',
    defaultSource: 'F0-07 bound: 1000 events × 32KB p95 payload budget',
    adjustableBy: 'owning slice after measurement',
  }),
  durableJobMaxAttempts: entry({
    value: 5,
    unit: 'attempts',
    owner: 'support',
    defaultSource: 'F0-07 bounded retry; terminal failure clears payload and stays visible',
    adjustableBy: 'owning slice after measurement',
  }),
  durableJobBaseDelayMs: entry({
    value: 250,
    unit: 'ms',
    owner: 'support',
    defaultSource: 'F0-07 exponential backoff base (250ms × 2^n)',
    adjustableBy: 'owning slice after measurement',
  }),
  contextBuildTimeoutMs: entry({
    value: 1500,
    unit: 'ms',
    owner: 'agent-runtime',
    defaultSource: 'F0-08 conservative bound well under the 10s hook timeout; F0-12 freezes after measurement',
    adjustableBy: 'owning slice after measurement',
  }),
  durableJobPollIntervalMs: entry({
    value: 250,
    unit: 'ms',
    owner: 'support',
    defaultSource: 'F0-07 conservative default pending plan §11 measurement',
    adjustableBy: 'owning slice after measurement',
  }),
  backupManagedRetentionCount: entry({
    value: 10,
    unit: 'archives',
    owner: 'platform',
    defaultSource: 'F0-10 bounded rotation for managed backups under dataDir/backups',
    adjustableBy: 'owning slice after measurement',
  }),
  installerCoreStartTimeoutMs: entry({
    value: 15000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-11 bound for a launchd-started core to publish and answer health',
    adjustableBy: 'owning slice after measurement',
  }),
  installerCoreStopTimeoutMs: entry({
    value: 10000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-11 bound for a booted-out core to release its runtime descriptor',
    adjustableBy: 'owning slice after measurement',
  }),
  coreHealthProbeTimeoutMs: entry({
    value: 2000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-11 shared bound for one /health/live probe (installer + doctor)',
    adjustableBy: 'owning slice after measurement',
  }),
  installerPollIntervalMs: entry({
    value: 200,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-11 poll cadence while waiting for core start/stop',
    adjustableBy: 'owning slice after measurement',
  }),
  launchctlTimeoutMs: entry({
    value: 30000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-11 conservative bound for one launchctl mutation',
    adjustableBy: 'owning slice after measurement',
  }),
  codexCliMutationTimeoutMs: entry({
    value: 60000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-11 bound for one Codex plugin mutation command',
    adjustableBy: 'owning slice after measurement',
  }),
  coreLogMaxBytes: entry({
    value: 10 * 1024 * 1024,
    unit: 'bytes',
    owner: 'platform',
    defaultSource: 'F0-11 rotation threshold for launchd-captured core logs',
    adjustableBy: 'owning slice after measurement',
  }),
} as const;
