import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { installationBootstrapCredentialAccountV2 } from '@sapilume/contracts/credential-account';
import { materializeAgentConnectorGapMarkers } from '../adapters/agent-connector/agent-connector-gap-projection.js';
import type { ClaudeCodeHistorySource } from '../adapters/claude-code/claude-code-conversation-history-reader.js';
import type { ClaudeCodeHookProbe, ClaudeCodeInstallationProbe } from '../adapters/claude-code/claude-code-observation.js';
import type { ClineHistorySource } from '../adapters/cline/cline-conversation-history-reader.js';
import type { ClineInstallationProbe, ClinePluginProbe } from '../adapters/cline/cline-observation.js';
import type { CodexHistorySource } from '../adapters/codex/codex-conversation-history-reader.js';
import type { CodexInstallationProbe, CodexPluginProbe } from '../adapters/codex/codex-observation.js';
import { buildSessionEndWatcher } from '../adapters/codex/codex-session-end-observation.js';
import type { HermesHistorySource } from '../adapters/hermes/hermes-conversation-history-reader.js';
import type { HermesInstallationProbe, HermesPluginProbe } from '../adapters/hermes/hermes-observation.js';
import { buildControlCenterServer, type ControlCenterServerOptions } from '../adapters/loopback-http/server.js';
import type { OpenClawHistorySource } from '../adapters/openclaw/openclaw-conversation-history-reader.js';
import type { OpenClawInstallationProbe, OpenClawPluginProbe } from '../adapters/openclaw/openclaw-observation.js';
import type { OpenCodeHistorySource } from '../adapters/opencode/opencode-conversation-history-reader.js';
import type { OpenCodeInstallationProbe, OpenCodePluginProbe } from '../adapters/opencode/opencode-observation.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { runMigrations } from '../adapters/sqlite/migrations.js';
import { SqlitePortableRestoreOperationRepository } from '../adapters/sqlite/portable-restore-operation-repository.js';
import { config } from '../config.js';
import type { ConversationHistoryReader } from '../modules/source-evidence/source-conversation-history-contract.js';
import { createDefaultPlatformAdapter } from '../platform/default-platform.js';
import type { PlatformAdapter } from '../platform/platform-adapter.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { supportErrorCode } from '../support/error-code.js';
import { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';
import type { BackupCreateDeps } from './backup-restore.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from './control-center-credential.js';
import { ControlCenterBrowserOpenFailed, openControlCenter } from './control-center-launcher.js';
import { ControlCenterPortConflict, controlCenterCandidatePorts } from './control-center-port-selection.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import { coreStackServerOptions } from './control-center-stack-binding.js';
import { acquireCoreInstanceLock } from './core-instance-lock.js';
import { rotateCoreLogs } from './core-log-rotation.js';
import { type CoreRuntimePlatformPolicy, coreRuntimePlatformPolicyFor } from './core-runtime-platform-policy.js';
import { buildCoreStack, type CoreStack } from './core-stack.js';
import { CoreStackStartupFailure } from './core-stack-contract.js';
import { ensureOwnedBootstrapCredential, requireOwnedBootstrapCredential } from './credential-ownership.js';
import { sweepExportStagingDirectories } from './export-composer.js';
import { enforceOwnerOnlyUmask } from './fs-target-discipline.js';
import type { ActivePair } from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { assertLegacyAdoptionFenceAbsent, assertLegacyBaselineWriterAbsent } from './legacy-adoption-fence.js';
import { legacyBootstrapCredentialAccount } from './legacy-credential-account.js';
import { LifecycleCredentialRegistry } from './lifecycle-credential-registry.js';
import { defaultControlCenterUiDir, defaultMigrationsDir } from './paths.js';
import { createPortableArchiveCryptoPolicy } from './portable-archive-crypto-policy.js';
import { PortableArchiveRestoreCoordinator } from './portable-archive-restore.js';
import { RegisteredSecureCredentialStore } from './registered-credentials.js';
import type { CoreRuntimeComposition, RunningCore } from './running-core-lifecycle.js';
import { WebSessionBootstrap } from './web-session-bootstrap.js';

export type { RunningCore } from './running-core-lifecycle.js';

const AUTO_OPEN_SETTING_KEY = 'control_center.auto_opened_at_ms';
const AGENT_CATALOG_SYNC_SETTING_KEY = 'agent_catalog.initial_sync_completed_at_ms';

export interface StartCoreOptions {
  managedInstallLayout?: import('./install-layout.js').InstallLayout | undefined;
  dataDir?: string | undefined;
  port?: number | undefined;
  platform?: PlatformAdapter | undefined;
  autoOpen?: boolean | undefined;
  uiDir?: string | undefined;
  migrationsDir?: string | undefined;
  workBuddyProbe?: import('../adapters/workbuddy/workbuddy-observation.js').WorkBuddyInstallationProbe | undefined;
  workBuddyHookProbe?: import('../adapters/workbuddy/workbuddy-observation.js').WorkBuddyHookProbe | undefined;
  workBuddyProfileRoot?: string | undefined;
  workBuddyHistorySource?: import('../adapters/workbuddy/workbuddy-history.js').WorkBuddyHistorySource | undefined;
  codexProbe?: CodexInstallationProbe | undefined;
  codexPluginProbe?: CodexPluginProbe | undefined;
  claudeCodeProbe?: ClaudeCodeInstallationProbe | undefined;
  claudeCodeHookProbe?: ClaudeCodeHookProbe | undefined;
  openCodeProbe?: OpenCodeInstallationProbe | undefined;
  openCodePluginProbe?: OpenCodePluginProbe | undefined;
  hermesProbe?: HermesInstallationProbe | undefined;
  hermesPluginProbe?: HermesPluginProbe | undefined;
  clineProbe?: ClineInstallationProbe | undefined;
  clinePluginProbe?: ClinePluginProbe | undefined;
  openClawProbe?: OpenClawInstallationProbe | undefined;
  openClawPluginProbe?: OpenClawPluginProbe | undefined;
  /** Composition-injected ConversationHistoryReader instances (default: none). */
  conversationHistoryReaders?: readonly ConversationHistoryReader[] | undefined;
  codexHistorySource?: CodexHistorySource | undefined;
  claudeCodeHistorySource?: ClaudeCodeHistorySource | undefined;
  openCodeHistorySource?: OpenCodeHistorySource | undefined;
  hermesHistorySource?: HermesHistorySource | undefined;
  clineHistorySource?: ClineHistorySource | undefined;
  openClawHistorySource?: OpenClawHistorySource | undefined;
  /** P2-02A test seam: an injected model transport for the e2e harness. */
  modelTransport?: import('../adapters/cognition-model/cognition-json-adapter.js').ModelTransport | undefined;
  /** P5-06B test seam: production omits this and uses the guarded Node HTTPS transport. */
  publicWebTransport?: import('../adapters/external-search/public-web-transport.js').PublicWebTransport | undefined;
  /** Test seam for observing the canonical request-admission owner. */
  admissionGate?: ApplicationAdmissionGate | undefined;
  /** Explicit runtime owner policy for platform-bound lifecycle tests. */
  runtimePlatformPolicy?: CoreRuntimePlatformPolicy | undefined;
  lifecycle?:
    | {
        readonly installationRoot: string;
        readonly controlRoot: string;
        readonly storePath: string;
        readonly installationId: string;
        readonly controlCenterPort: number;
        readonly pair: ActivePair;
        readonly baton: InstallationLifecycleLockBaton;
        readonly activate: (facts: { readonly url: string; readonly uiRoot: string }) => Promise<boolean>;
        readonly queueServiceRestart?: (() => void) | undefined;
      }
    | undefined;
}

function createCoreStackBuilder(input: {
  readonly dbPath: string;
  readonly installationId: string;
  readonly requestedDataDir: string;
  readonly lifecycle: StartCoreOptions['lifecycle'];
  readonly credentials: RegisteredSecureCredentialStore;
  readonly admissionGate: ApplicationAdmissionGate;
  readonly options: StartCoreOptions;
  readonly runtimePlatformPolicy: CoreRuntimePlatformPolicy;
}): (database: SqliteDatabase) => CoreStack {
  const { lifecycle, options } = input;
  return (database) =>
    buildCoreStack({
      database,
      portableArchivePlatformPolicy: input.runtimePlatformPolicy.portableArchive,
      directoryFileRead: input.runtimePlatformPolicy.createDirectoryFileRead(database),
      readModelPublication: input.runtimePlatformPolicy.readModelPublication,
      createLifecycle: input.runtimePlatformPolicy.createStackLifecycle,
      readerCancellationSettlementMs: input.runtimePlatformPolicy.readerCancellationSettlementMs,
      admissionGate: input.admissionGate,
      databasePath: input.dbPath,
      installationId: input.installationId,
      requestedDataDir: input.requestedDataDir,
      managedInstallLayout: options.managedInstallLayout,
      diagnosticsLifecycle:
        lifecycle === undefined
          ? undefined
          : {
              nodePath: process.execPath,
              childEntrypoint: realpathSync.native(join(lifecycle.pair.executableRoot, 'core', 'diagnostic-sqlite-child.mjs')),
              executableRoot: realpathSync.native(lifecycle.pair.executableRoot),
              temporaryRoot: join(lifecycle.controlRoot, 'diagnostics'),
              readCut: () => {
                const stored = new InstallationLifecycleStore(lifecycle.storePath).read();
                if (stored === null || stored.launcherControl.installationState.mode !== 'ACTIVE') {
                  throw new Error('DIAGNOSTIC_ACTIVE_PAIR_STALE');
                }
                const active = stored.launcherControl.installationState.activePair;
                if (
                  active === null ||
                  active.pairId !== lifecycle.pair.pairId ||
                  active.executableGenerationId !== lifecycle.pair.executableGenerationId ||
                  active.dataGenerationId !== lifecycle.pair.dataGenerationId
                ) {
                  throw new Error('DIAGNOSTIC_ACTIVE_PAIR_STALE');
                }
                return {
                  storeRevision: stored.launcherControl.storeRevision,
                  activePairRevision: stored.launcherControl.activePairRevision,
                  activePairBindingId: active.activePairBindingId,
                  dataRoot: realpathSync.native(active.dataDir),
                  dataRootIdentity: active.dataDirIdentity,
                  lifecycle: {
                    storeVersion: stored.storeVersion,
                    operationalHealth: stored.launcherControl.operationalHealth,
                    applicationBarrierClosed: stored.launcherControl.applicationBarrier.mode === 'CLOSED',
                    currentOperationKind: stored.coordinatorPayload.currentOperation?.kind ?? null,
                    activePackageIdentityPresent: stored.storeVersion === 3 && stored.coordinatorPayload.activePackageIdentity !== null,
                    trustHighwaterPresent: stored.storeVersion === 3 && stored.coordinatorPayload.trustHighwater !== null,
                  },
                };
              },
            },
      credentials: input.credentials,
      publicWebTransport: options.publicWebTransport,
      workBuddyProbe: options.workBuddyProbe,
      workBuddyHookProbe: options.workBuddyHookProbe,
      workBuddyProfileRoot: options.workBuddyProfileRoot,
      workBuddyHistorySource: options.workBuddyHistorySource,
      codexProbe: options.codexProbe,
      codexPluginProbe: options.codexPluginProbe,
      claudeCodeProbe: options.claudeCodeProbe,
      claudeCodeHookProbe: options.claudeCodeHookProbe,
      openCodeProbe: options.openCodeProbe,
      openCodePluginProbe: options.openCodePluginProbe,
      hermesProbe: options.hermesProbe,
      hermesPluginProbe: options.hermesPluginProbe,
      clineProbe: options.clineProbe,
      clinePluginProbe: options.clinePluginProbe,
      openClawProbe: options.openClawProbe,
      openClawPluginProbe: options.openClawPluginProbe,
      conversationHistoryReaders: options.conversationHistoryReaders,
      codexHistorySource: options.codexHistorySource,
      claudeCodeHistorySource: options.claudeCodeHistorySource,
      openCodeHistorySource: options.openCodeHistorySource,
      hermesHistorySource: options.hermesHistorySource,
      clineHistorySource: options.clineHistorySource,
      openClawHistorySource: options.openClawHistorySource,
      modelTransport: options.modelTransport,
    });
}

function createCanonicalOwnerControls(input: {
  readonly live: { stack: CoreStack };
  readonly dataDir: string;
  readonly lifecycle: StartCoreOptions['lifecycle'];
  readonly runtimePlatformPolicy: CoreRuntimePlatformPolicy;
}): { readonly synchronizeAgentCatalog: () => Promise<void>; readonly startCanonicalOwners: () => Promise<void> } {
  const synchronizeAgentCatalog = async (): Promise<void> => {
    const initialCatalogSync = input.live.stack.settings.get(AGENT_CATALOG_SYNC_SETTING_KEY) === null;
    await input.live.stack.agentGateway.syncCatalog({
      initialDeploymentSync: initialCatalogSync,
      onCommit: (agentTypes) => {
        for (const agentType of agentTypes) input.live.stack.needsAttention.resolveFor('AGENT_REPROBE_FAILED', agentType);
      },
    });
    if (initialCatalogSync) input.live.stack.settings.set(AGENT_CATALOG_SYNC_SETTING_KEY, String(Date.now()));
  };
  const startCanonicalOwners = async (): Promise<void> => {
    await input.live.stack.portableArchive.recover(Date.now());
    input.live.stack.agentGateway.beginCoreEpoch();
    try {
      input.live.stack.synchronizeFailureProjection();
    } catch (error) {
      process.stderr.write(`[sapilume] durable failure projection failed (${supportErrorCode(error)})\n`);
    }
    await input.live.stack.durableWorkRunner.runDueNow({ lanes: ['CAPTURE'] });
    input.live.stack.durableWorkRunner.start(config.durableWorkPollIntervalMs.value, { lanes: ['CAPTURE'] });
    materializeAgentConnectorGapMarkers(input.dataDir, input.live.stack.db, input.live.stack.needsAttention, input.live.stack.activityLog);
    if (
      input.lifecycle === undefined ||
      input.live.stack.userControl.getState().onboardingStep === 'done' ||
      input.live.stack.agentGateway.hasPersistedRegistration()
    ) {
      await synchronizeAgentCatalog();
    }
    input.runtimePlatformPolicy.startDatabasePublication(input.live.stack.db);
  };
  return { synchronizeAgentCatalog, startCanonicalOwners };
}

function createPortableRestoreFactory(input: {
  readonly lifecycle: StartCoreOptions['lifecycle'];
  readonly migrationsDir: string;
  readonly installationId: string;
  readonly dataDir: string;
  readonly sessionBootstrap: WebSessionBootstrap;
  readonly admissionGate: ApplicationAdmissionGate;
  readonly cryptoPolicy: ReturnType<typeof createPortableArchiveCryptoPolicy>;
  readonly readModelPublication: CoreRuntimePlatformPolicy['readModelPublication'];
  readonly scheduleGracefulExit: () => void;
}): (stack: CoreStack) => PortableArchiveRestoreCoordinator | null {
  if (input.lifecycle === undefined) return () => null;
  const lifecycle = input.lifecycle;
  return (stack) =>
    new PortableArchiveRestoreCoordinator({
      database: stack.db,
      operations: new SqlitePortableRestoreOperationRepository(stack.db),
      lifecycleStore: new InstallationLifecycleStore(lifecycle.storePath),
      lifecycleBaton: lifecycle.baton,
      lifecyclePair: lifecycle.pair,
      layout: { generationsRoot: join(lifecycle.installationRoot, 'generations') },
      migrationsDir: input.migrationsDir,
      installationId: input.installationId,
      controlCenterPort: lifecycle.controlCenterPort,
      dataDir: input.dataDir,
      sqliteBusyTimeoutMs: config.sqliteBusyTimeoutMs.value,
      sessions: stack.sessions,
      sessionBootstrap: input.sessionBootstrap,
      admissionGate: input.admissionGate,
      drainOwnerWrites: () => stack.stopBackgroundWork(),
      resumeOwnerWrites: () => stack.startBackgroundWork(config.durableWorkPollIntervalMs.value),
      scheduleGracefulExit: input.scheduleGracefulExit,
      cryptoPolicy: input.cryptoPolicy,
      readModelPublication: input.readModelPublication,
    });
}

/**
 * Composition root: opens the only SQLite connection, runs migrations, wires
 * UserControl and the loopback HTTP adapter. Port resolution is stable:
 * an explicit port wins; otherwise the persisted installation port is used
 * and a conflict is an error, never a silent port switch.
 */
export async function startCore(options: StartCoreOptions = {}): Promise<RunningCore> {
  enforceOwnerOnlyUmask();
  const platform = options.platform ?? createDefaultPlatformAdapter();
  const runtimePlatformPolicy = options.runtimePlatformPolicy ?? coreRuntimePlatformPolicyFor(platform.kind);
  const databasePlatformPolicy = runtimePlatformPolicy.database;
  const lifecycle = options.lifecycle;
  if (lifecycle !== undefined && !lifecycle.baton.isHeld()) throw new Error('INSTALLATION_LIFECYCLE_BATON_NOT_HELD');
  if (lifecycle !== undefined) {
    const stored = new InstallationLifecycleStore(lifecycle.storePath).read();
    const invalid = (detail: string): Error => new Error(detail);
    if (
      stored === null ||
      stored.launcherControl.installationId !== lifecycle.installationId ||
      stored.launcherControl.controlCenterPort !== lifecycle.controlCenterPort ||
      stored.launcherControl.installationState.mode !== 'ACTIVE' ||
      canonicalJsonScj1(stored.launcherControl.installationState.activePair, invalid) !== canonicalJsonScj1(lifecycle.pair, invalid) ||
      stored.coordinatorPayload.roots.installationRoot !== lifecycle.installationRoot ||
      stored.coordinatorPayload.roots.controlRoot !== lifecycle.controlRoot
    ) {
      throw new Error('INSTALLATION_LIFECYCLE_CORE_CONTEXT_STALE');
    }
  }
  const requestedDataDir = lifecycle?.pair.dataDir ?? options.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? platform.defaultDataDir();
  if (lifecycle === undefined) assertLegacyAdoptionFenceAbsent(requestedDataDir);
  const instanceLock = lifecycle === undefined ? acquireCoreInstanceLock(requestedDataDir) : { dataDir: lifecycle.pair.dataDir, release: () => undefined };
  const dataDir = lifecycle?.pair.dataDir ?? instanceLock.dataDir;
  const operationalRoot = lifecycle?.controlRoot ?? dataDir;
  const dbPath = join(dataDir, 'sapilume.db');
  const db = (() => {
    try {
      if (lifecycle === undefined) assertLegacyBaselineWriterAbsent(dataDir);
      // Bound launchd-captured logs even under a KeepAlive crash loop. Only
      // the process that owns the data directory may rotate them.
      rotateCoreLogs(operationalRoot);
      // Resolve precommit rollback or committed retirement before opening
      // SQLite. An ambiguous file set must also block scratch cleanup.
      runtimePlatformPolicy.databaseSwitch.recover(dbPath);
      runtimePlatformPolicy.databaseSwitch.physicalFiles.sweepBackupScratchFiles(dataDir);
      sweepExportStagingDirectories(dataDir);
      return databasePlatformPolicy.openDatabase(dbPath, config.sqliteBusyTimeoutMs.value);
    } catch (error) {
      // Every operation after lock acquisition belongs to the same startup
      // transaction. Pre-open filesystem failures must not leak the lock.
      cleanupAndRethrow(error, 'core startup failed and its instance lock could not release', [() => instanceLock.release()]);
    }
  })();
  const runtimeRoot = lifecycle === undefined ? dataDir : join(lifecycle.controlRoot, 'runtime');
  const runtimeFiles = new ControlCenterRuntimeFiles(dataDir, runtimeRoot);
  const credentialRegistry =
    lifecycle === undefined ? runtimeFiles : new LifecycleCredentialRegistry(new InstallationLifecycleStore(lifecycle.storePath), lifecycle.baton);
  const registeredCredentials = new RegisteredSecureCredentialStore(platform.credentials, credentialRegistry);
  let publishedRuntimeId: string | null = null;
  const createdCredentialAccounts: Array<{ service: string; account: string }> = [];
  let installationPersisted = false;
  let builtStack: CoreStack | null = null;
  let runtimeComposition: CoreRuntimeComposition | null = null;

  try {
    const migrationsDir = options.migrationsDir ?? defaultMigrationsDir;
    runMigrations(db, migrationsDir);
    // Establish installation identity before asynchronous owner diagnostics can run.
    const existing = new SqliteInstallationRepository(db).get();
    installationPersisted = existing !== null;
    const retainedInstallationId = lifecycle === undefined ? runtimeFiles.readInstallationIdentity() : null;
    const installationId = lifecycle?.installationId ?? existing?.installationId ?? retainedInstallationId ?? randomUUID();
    // Credential ownership is derived from the stable requested path, not a
    // transient realpath alias (for example /var versus /private/var). The
    // same account must remain computable after the directory is deleted.
    const scopedBootstrapAccount =
      lifecycle === undefined ? legacyBootstrapCredentialAccount(requestedDataDir) : installationBootstrapCredentialAccountV2(installationId);
    if (lifecycle === undefined) runtimeFiles.ensureInstallationIdentity(installationId);
    else {
      if (existing === null) throw new Error('INSTALLATION_ACTIVE_PAIR_BINDING_ABSENT');
      new SqliteInstallationRepository(db).assertActivePairBinding({
        installationId,
        controlCenterPort: lifecycle.controlCenterPort,
        dataGenerationId: lifecycle.pair.dataGenerationId,
        activePairBindingId: lifecycle.pair.activePairBindingId,
      });
    }
    // Restore rebuilds every database-bound owner through this one stack factory.
    const admissionGate = options.admissionGate ?? new ApplicationAdmissionGate(false);
    const portableArchiveCryptoPolicy = createPortableArchiveCryptoPolicy();
    admissionGate.close();
    const buildStack = createCoreStackBuilder({
      dbPath,
      installationId,
      requestedDataDir,
      lifecycle,
      credentials: registeredCredentials,
      admissionGate,
      options,
      runtimePlatformPolicy,
    });

    const live: { stack: CoreStack } = { stack: buildStack(db) };
    builtStack = live.stack;
    const { synchronizeAgentCatalog, startCanonicalOwners } = createCanonicalOwnerControls({
      live,
      dataDir,
      lifecycle,
      runtimePlatformPolicy,
    });
    const ensuredCredential =
      lifecycle === undefined
        ? await ensureOwnedBootstrapCredential({
            credentials: registeredCredentials,
            registry: credentialRegistry,
            service: CONTROL_CENTER_BOOTSTRAP_SERVICE,
            scopedAccount: scopedBootstrapAccount,
          })
        : {
            secret: await requireOwnedBootstrapCredential({
              credentials: registeredCredentials,
              registry: credentialRegistry,
              service: CONTROL_CENTER_BOOTSTRAP_SERVICE,
              scopedAccount: scopedBootstrapAccount,
            }),
            created: false,
          };
    if (ensuredCredential.created) {
      createdCredentialAccounts.push({
        service: CONTROL_CENTER_BOOTSTRAP_SERVICE,
        account: scopedBootstrapAccount,
      });
    }
    const bootstrapCredential = ensuredCredential.secret;
    const ensuredConnectorCredential =
      lifecycle === undefined
        ? await ensureOwnedBootstrapCredential({
            credentials: registeredCredentials,
            registry: credentialRegistry,
            service: CONNECTOR_BOOTSTRAP_SERVICE,
            scopedAccount: scopedBootstrapAccount,
          })
        : {
            secret: await requireOwnedBootstrapCredential({
              credentials: registeredCredentials,
              registry: credentialRegistry,
              service: CONNECTOR_BOOTSTRAP_SERVICE,
              scopedAccount: scopedBootstrapAccount,
            }),
            created: false,
          };
    if (ensuredConnectorCredential.created) {
      createdCredentialAccounts.push({
        service: CONNECTOR_BOOTSTRAP_SERVICE,
        account: scopedBootstrapAccount,
      });
    }
    const sessionBootstrap = new WebSessionBootstrap(bootstrapCredential, config.webSessionOpenTicketTtlMs.value);

    const envPort = process.env['SAPILUME_PORT'];
    const explicitPort = options.port ?? (envPort ? Number(envPort) : undefined);
    const candidatePorts =
      lifecycle === undefined
        ? controlCenterCandidatePorts({
            explicitPort,
            existingPort: existing?.controlCenterPort,
            defaultPort: config.controlCenterDefaultPort.value,
            probeLimit: config.controlCenterPortProbeLimit.value,
          })
        : [lifecycle.controlCenterPort];

    const backupDeps: BackupCreateDeps = {
      dataDir,
      dbPath,
      credentials: platform.credentials,
      installationId,
      migrationsDir,
      sqliteBusyTimeoutMs: config.sqliteBusyTimeoutMs.value,
      physicalFiles: runtimePlatformPolicy.databaseSwitch.physicalFiles,
      databasePolicy: databasePlatformPolicy,
    };
    let activeControlCenterPort = existing?.controlCenterPort ?? candidatePorts[0]!;

    // Handlers read module instances through this object per request, so a
    // restore rebinds it to the post-switch stack in place.
    const liveServerOptions: { current: ControlCenterServerOptions | null } = { current: null };
    const portableRestoreFor = createPortableRestoreFactory({
      lifecycle,
      migrationsDir,
      installationId,
      dataDir,
      sessionBootstrap,
      admissionGate,
      cryptoPolicy: portableArchiveCryptoPolicy,
      readModelPublication: runtimePlatformPolicy.readModelPublication,
      scheduleGracefulExit: () => runtimeComposition?.schedulePortableRestoreRestart(),
    });
    const rewireServerStack = (stack: CoreStack): void => {
      const target = liveServerOptions.current;
      if (target !== null) {
        const binding = coreStackServerOptions(stack);
        const portableRestore = portableRestoreFor(stack);
        Object.assign(target, binding, { portableRestore });
      }
    };
    const prepareLiveStackPublication = (stack: CoreStack): (() => void) => {
      const target = liveServerOptions.current;
      const binding = target === null ? null : coreStackServerOptions(stack);
      const portableRestore = target === null ? null : portableRestoreFor(stack);
      let committed = false;
      return () => {
        if (committed) return;
        if (target !== null && binding !== null) Object.assign(target, binding, { portableRestore });
        live.stack = stack;
        sessionBootstrap.invalidateTickets();
        committed = true;
      };
    };
    const sharedRestoreInput = {
      backupDeps,
      live,
      buildStack,
      sessionBootstrap,
      migrationsDir,
      installationId,
      activeControlCenterPort: () => activeControlCenterPort,
      durableWorkPollIntervalMs: config.durableWorkPollIntervalMs.value,
    };
    const runtimeOwner = runtimePlatformPolicy.createComposition({
      ...sharedRestoreInput,
      rewireServerStack,
      prepareLiveStackPublication,
      admissionGate,
      clearPublishedRuntime: () => {
        if (publishedRuntimeId === null) return;
        runtimeFiles.clear(publishedRuntimeId);
        publishedRuntimeId = null;
      },
      serialization: instanceLock,
      queueServiceRestart: lifecycle?.queueServiceRestart,
    });
    runtimeComposition = runtimeOwner;
    const backupRestore = runtimeOwner.backupRestore;
    for (const port of candidatePorts) {
      const runtimeId = randomUUID();
      const canonicalHostname = `sapilume-${installationId}-${port}.localhost`;
      const sessionEndWatcher = buildSessionEndWatcher(() => live.stack, admissionGate);
      const serverOptions: ControlCenterServerOptions = {
        host: '127.0.0.1',
        port,
        runtimeId,
        installationId,
        platform: {
          kind: platform.kind,
          credentialStoreLabel: platform.credentialStoreLabel,
        },
        canonicalHostname,
        ...coreStackServerOptions(live.stack),
        synchronizeAgentCatalog,
        portableRestore: portableRestoreFor(live.stack),
        connectorBootstrapCredential: ensuredConnectorCredential.secret,
        uiDir:
          options.uiDir ??
          (lifecycle === undefined
            ? (process.env['SAPILUME_UI_DIR'] ?? defaultControlCenterUiDir)
            : join(lifecycle.pair.executableRoot, lifecycle.pair.uiRootRelative)),
        sessionBootstrap,
        backupRestore,
        sessionEndWatcher,
        transaction: <T>(operation: () => T): T => live.stack.db.transaction(operation),
        admissionGate,
      };
      liveServerOptions.current = serverOptions;
      const app = buildControlCenterServer(serverOptions);
      try {
        await app.listen({ host: '127.0.0.1', port });
        activeControlCenterPort = port;
      } catch (error) {
        try {
          await runtimeOwner.closeFailedIngress({ server: app, watcher: sessionEndWatcher });
        } catch (cleanupError) {
          const cleanupErrors = cleanupError instanceof AggregateError ? cleanupError.errors : [cleanupError];
          throw new AggregateError([error, ...cleanupErrors], 'CONTROL_CENTER_LISTEN_AND_CLEANUP_FAILED');
        }
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          continue;
        }
        throw error;
      }
      runtimeOwner.attachIngress({ server: app, watcher: sessionEndWatcher });

      if (lifecycle !== undefined) {
        live.stack.installations.assertActivePairBinding({
          installationId,
          controlCenterPort: lifecycle.controlCenterPort,
          dataGenerationId: lifecycle.pair.dataGenerationId,
          activePairBindingId: lifecycle.pair.activePairBindingId,
        });
      } else if (!existing) {
        live.stack.installations.create(port, installationId);
        installationPersisted = true;
      } else if (existing.controlCenterPort !== port) {
        live.stack.installations.updateDevelopmentControlCenterPort(port);
      }

      const url = `http://${canonicalHostname}:${port}/`;
      const runtime = runtimeFiles.publish({
        runtimeId,
        installationId,
        bootstrapCredentialAccount: scopedBootstrapAccount,
        pid: process.pid,
        parentPid: process.ppid,
        port,
        canonicalUrl: url,
        startedAtMs: Date.now(),
      });
      publishedRuntimeId = runtime.runtimeId;

      const admissionReady =
        lifecycle === undefined ||
        (await lifecycle.activate({
          url,
          uiRoot: serverOptions.uiDir,
        }));
      if (admissionReady) {
        await startCanonicalOwners();
        admissionGate.open();
      }

      const autoOpen = options.autoOpen ?? process.env['SAPILUME_NO_AUTO_OPEN'] !== '1';
      if (admissionReady && autoOpen && live.stack.settings.get(AUTO_OPEN_SETTING_KEY) === null) {
        let browserOpened = false;
        try {
          await openControlCenter({ runtimeRoot }, platform);
          browserOpened = true;
        } catch (error) {
          if (!(error instanceof ControlCenterBrowserOpenFailed)) {
            throw error;
          }
          // OS browser opening is the only best-effort operation. The core
          // remains available and retries on a later start.
        }
        if (browserOpened) {
          live.stack.settings.set(AUTO_OPEN_SETTING_KEY, String(Date.now()));
        }
      }

      // Start owner lanes only after the HTTP runtime is live.
      if (admissionReady) live.stack.startBackgroundWork(config.durableWorkPollIntervalMs.value);

      return runtimeOwner.running({ url, port, dataDir });
    }

    throw new ControlCenterPortConflict(candidatePorts);
  } catch (error) {
    const primary = error instanceof CoreStackStartupFailure ? error.cause : error;
    const retirement =
      runtimeComposition === null
        ? await runtimePlatformPolicy.retireUncomposedStartup(db, instanceLock, error instanceof CoreStackStartupFailure ? error.coreStack : builtStack)
        : await runtimeComposition.retireStartupFailure();
    const cleanupErrors = [...retirement.failures];
    if (retirement.credentialCleanupSafe && !installationPersisted) {
      for (const created of createdCredentialAccounts) {
        try {
          await registeredCredentials.delete(created.service, created.account);
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([primary, ...cleanupErrors], 'CORE_START_AND_RESOURCE_CLEANUP_FAILED');
    }
    throw primary;
  }
}
