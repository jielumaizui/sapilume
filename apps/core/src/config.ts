/**
 * Typed configuration registry (F0-01 subset).
 *
 * Every tunable records unit, owner, default source and who may adjust it.
 * Values must not be re-declared as magic numbers elsewhere. Each default
 * records the bounded behavior it protects and may only be changed by its
 * owner; none are inherited from Mnemos.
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
  sqliteBusyTimeoutMs: entry({
    value: 5000,
    unit: 'ms',
    owner: 'sqlite-adapter',
    defaultSource: 'F0-01 bounded wait before SQLite writer contention is surfaced',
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
  codexProbeTimeoutMs: entry({
    value: 3000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-03 conservative bound for read-only Codex CLI/bundle probes',
    adjustableBy: 'owning slice after measurement',
  }),
  nativeAgentCliProbeTimeoutMs: entry({
    value: 10_000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'Observed native Agent CLI cold starts under macOS LaunchAgent scheduling',
    adjustableBy: 'owning slice after measurement',
  }),
  agentNativeSessionMaxTracked: entry({
    value: 256,
    unit: 'native-sessions',
    owner: 'local-agent-gateway',
    defaultSource: 'F0-05 bound for the transient native-session last-seen map; an evicted session is re-observed on its next event',
    adjustableBy: 'owning slice after measurement',
  }),
  codexHostProcessMaxWatches: entry({
    value: 64,
    unit: 'host-processes',
    owner: 'session-end-watcher',
    defaultSource: 'F0-12 bounded fallback registry for Codex surfaces that omit SessionEnd; repeated Hook observations coalesce by native session',
    adjustableBy: 'owning slice after measurement',
  }),
  codexHostProcessPollIntervalMs: entry({
    value: 500,
    unit: 'ms',
    owner: 'session-end-watcher',
    defaultSource: 'F0-12 bounded process-exit observation cadence; every poll reads all watched PIDs in one ps invocation',
    adjustableBy: 'owning slice after measurement',
  }),
  codexHostProcessProbeTimeoutMs: entry({
    value: 1000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-12 bound for one content-free Codex host identity probe',
    adjustableBy: 'owning slice after measurement',
  }),
  inboxMaxPendingEvents: entry({
    value: 1000,
    unit: 'events',
    owner: 'local-agent-gateway',
    defaultSource: 'F0-07 bounded offline acceptance budget paired with the 32MiB byte cap',
    adjustableBy: 'owning slice after measurement',
  }),
  inboxMaxPendingPayloadBytes: entry({
    value: 32 * 1024 * 1024,
    unit: 'bytes',
    owner: 'local-agent-gateway',
    defaultSource: 'F0-07 bound: 1000 events × 32KB p95 payload budget',
    adjustableBy: 'owning slice after measurement',
  }),
  inboxTerminalReceiptRetentionMs: entry({
    value: 24 * 60 * 60 * 1000,
    unit: 'ms',
    owner: 'local-agent-gateway',
    defaultSource: 'F0-07 24h bridge-retry window; canonical user-event idempotency remains in SourceEvidence',
    adjustableBy: 'owning slice after measurement',
  }),
  durableWorkMaxAttempts: entry({
    value: 5,
    unit: 'attempts',
    owner: 'support',
    defaultSource: 'F0-07 bounded retry; terminal failure clears payload and stays visible',
    adjustableBy: 'owning slice after measurement',
  }),
  durableWorkBaseDelayMs: entry({
    value: 250,
    unit: 'ms',
    owner: 'support',
    defaultSource: 'F0-07 exponential backoff base (250ms × 2^n)',
    adjustableBy: 'owning slice after measurement',
  }),
  durableWorkJitterRatio: entry({
    value: 0.2,
    unit: 'ratio',
    owner: 'support',
    defaultSource: 'F0-07 deterministic ±20% jitter prevents synchronized retries',
    adjustableBy: 'owning slice after measurement',
  }),
  contextBuildTimeoutMs: entry({
    value: 1500,
    unit: 'ms',
    owner: 'agent-runtime',
    defaultSource: 'F0-08 bounded below the 10s Hook timeout, leaving bridge and network budget',
    adjustableBy: 'owning slice after measurement',
  }),
  durableWorkPollIntervalMs: entry({
    value: 250,
    unit: 'ms',
    owner: 'support',
    defaultSource: 'F0-07 bounded owner polling cadence; CAPTURE catches up at boot while MODEL/MAINTENANCE start after the live surface',
    adjustableBy: 'owning slice after measurement',
  }),
  ownerWorkClaimLeaseMs: entry({
    value: 30_000,
    unit: 'ms',
    owner: 'support',
    defaultSource: 'F1-03 bound on one claimed owner transaction; expired leases fence durable owners and process-local epochs are abandoned at restart',
    adjustableBy: 'owning slice after measurement',
  }),
  cognitionCommandInteractiveBudgetMs: entry({
    value: 8000,
    unit: 'ms',
    owner: 'cognition',
    defaultSource: 'F1-05 bounded interactive wait of one explicit command submit before the honest PROCESSING receipt',
    adjustableBy: 'owning slice after measurement',
  }),
  cognitionCommandStatusPollIntervalMs: entry({
    value: 10,
    unit: 'ms',
    owner: 'cognition',
    defaultSource: 'bounded observation of explicit commands while the MODEL lane owns execution',
    adjustableBy: 'owning slice after measurement',
  }),
  importMultipartMaxFields: entry({
    value: 8,
    unit: 'fields',
    owner: 'loopback-http',
    defaultSource: 'F1-02 bound on the whitelisted import form fields (3 used, headroom for replay-safe duplicates)',
    adjustableBy: 'owning slice after measurement',
  }),
  importMultipartMaxFieldSizeBytes: entry({
    value: 1024,
    unit: 'bytes',
    owner: 'loopback-http',
    defaultSource: 'F1-02 bound on one import field value (ids, mode token)',
    adjustableBy: 'owning slice after measurement',
  }),
  importMultipartMaxParts: entry({
    value: 12,
    unit: 'parts',
    owner: 'loopback-http',
    defaultSource: 'F1-02 bound on total multipart parts so a hostile stream cannot exhaust parsing',
    adjustableBy: 'owning slice after measurement',
  }),
  backupManagedRetentionCount: entry({
    value: 10,
    unit: 'archives',
    owner: 'platform',
    defaultSource: 'F0-10 bounded rotation for managed backups under dataDir/backups',
    adjustableBy: 'owning slice after measurement',
  }),
  lifecycleNativeTransitionTimeoutMs: entry({
    value: 30000,
    unit: 'ms',
    owner: 'installation-lifecycle',
    defaultSource: 'P2-06E shared bound for one native service stop, switch, activation or rollback transition',
    adjustableBy: 'owning slice after measurement',
  }),
  coreHealthProbeTimeoutMs: entry({
    value: 2000,
    unit: 'ms',
    owner: 'platform',
    defaultSource: 'F0-11 bound for one /health/live diagnostic probe',
    adjustableBy: 'owning slice after measurement',
  }),
  lifecyclePollIntervalMs: entry({
    value: 50,
    unit: 'ms',
    owner: 'installation-lifecycle',
    defaultSource: 'P2-06E poll cadence for bounded native lifecycle observation',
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
