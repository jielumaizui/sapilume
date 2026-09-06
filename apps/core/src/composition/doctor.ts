import { join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { PLATFORM_DIAGNOSTICS_FILENAME, RUNTIME_DESCRIPTOR_FILENAME, RuntimeDescriptorSchema } from '@sapilume/contracts/runtime-descriptor';
import { config } from '../config.js';
import { verifyCoreLiveness } from '../support/core-liveness.js';
import { diagnosticRegistry } from '../support/diagnostic-catalog.js';
import { DIAGNOSTIC_REGISTRY_VERSION } from '../support/diagnostic-check.js';
import { type OfflineReportFacts, OfflineReportFactsSchema, RenderableUtcEpochMillisecondsSchema } from '../support/diagnostic-facts.js';
import { runDiagnosticChecks } from '../support/diagnostic-runner.js';
import { readInstalledCoreVersion } from '../support/diagnostics-read-model.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import { verifyRootIdentityV1 } from './root-identity-v1.js';

export interface DoctorReport {
  readonly schema: 'OFFLINE_DIAGNOSTIC_REPORT_V1';
  readonly registryVersion: typeof DIAGNOSTIC_REGISTRY_VERSION;
  readonly mode: 'OFFLINE';
  readonly cost: 'SUMMARY' | 'FULL';
  readonly status: 'PASS' | 'WARN' | 'FAIL';
  readonly reasonCode: string;
  readonly build: {
    readonly coreVersion: string | null;
    readonly nodeVersion: string;
    readonly platform: string;
    readonly architecture: string;
  };
  readonly installation: {
    readonly storeStatus: 'ABSENT' | 'VALID' | 'INVALID';
    readonly storeVersion: number | null;
    readonly storeRevision: number | null;
    readonly activePairRevision: number | null;
    readonly operationalHealth: 'HEALTHY' | 'REPAIR_REQUIRED' | null;
    readonly applicationBarrier: 'OPEN' | 'CLOSED' | 'DRAINING' | null;
    readonly installationState: 'ACTIVE' | 'UNINSTALLED_DATA_RETAINED' | 'UNINSTALLED_DATA_DELETED' | 'LIFECYCLE_PREPARING' | null;
    readonly currentOperationKind: string | null;
    readonly activeExecutable: 'ACTIVE_EXECUTABLE' | null;
    readonly activeData: 'ACTIVE_DATA' | null;
    readonly stableRuntimeInventoryDigest: string | null;
    readonly activePackageBuildIdentity: string | null;
    readonly trustPolicyFingerprint: string | null;
    readonly identityStatus: 'VALID' | 'INVALID' | 'NOT_APPLICABLE';
    readonly errorCode: string | null;
  };
  readonly service: {
    readonly definition: 'ABSENT' | 'MATCH' | 'MISMATCH' | 'UNKNOWN';
    readonly loaded: boolean | null;
    readonly pid: number | null;
    readonly errorCode: string | null;
  };
  readonly coreRunning: boolean;
  readonly corePid: number | null;
  readonly port: number | null;
  readonly coreError: string | null;
  readonly gapMarkerCount: number;
  /** Non-null means the raw gap inventory was only partially observable. */
  readonly gapMarkerError: string | null;
  readonly recentGapMarkers: Array<{
    atMs: number;
    eventKind: string;
    errorCode: string;
  }>;
}

const DIAGNOSTICS_FILE = PLATFORM_DIAGNOSTICS_FILENAME;
const RECENT_LIMIT = 5;
const CONTENT_FREE_CODE = /^[A-Z][A-Z0-9_]{0,127}$/u;

export interface DoctorOptions {
  readonly deep?: boolean | undefined;
  readonly lifecycle?:
    | {
        readonly storePath: string;
        readonly runtimeDescriptorPath: string;
        readonly service?:
          | {
              readonly expectedDefinition: string;
              readInstalledDefinition(): string | null;
              isLoaded(): Promise<boolean>;
              loadedPid(): Promise<number | null>;
            }
          | undefined;
      }
    | undefined;
}

/**
 * Offline-capable diagnostics: reports whether a core is running for this
 * data dir and the bridge's content-free GapMarkers. It opens no SQLite
 * database, reads no Agent profile, starts no Agent/model process and mutates
 * nothing.
 */
async function collectDoctorFacts(dataDir: string, options: DoctorOptions): Promise<OfflineReportFacts> {
  let diagnosticDataDir = dataDir;
  let installation: DoctorReport['installation'] = {
    storeStatus: 'ABSENT',
    storeVersion: null,
    storeRevision: null,
    activePairRevision: null,
    operationalHealth: null,
    applicationBarrier: null,
    installationState: null,
    currentOperationKind: null,
    activeExecutable: null,
    activeData: null,
    stableRuntimeInventoryDigest: null,
    activePackageBuildIdentity: null,
    trustPolicyFingerprint: null,
    identityStatus: 'NOT_APPLICABLE',
    errorCode: null,
  };
  if (options.lifecycle !== undefined) {
    try {
      const stored = new InstallationLifecycleStore(options.lifecycle.storePath).read();
      if (stored !== null) {
        const state = stored.launcherControl.installationState;
        let identityStatus: DoctorReport['installation']['identityStatus'] = 'NOT_APPLICABLE';
        if (state.mode === 'ACTIVE') {
          diagnosticDataDir = state.activePair.dataDir;
          try {
            verifyRootIdentityV1(
              state.activePair.executableRoot,
              state.activePair.executableRootIdentity,
              () => new Error('ACTIVE_EXECUTABLE_IDENTITY_INVALID'),
            );
            verifyRootIdentityV1(state.activePair.dataDir, state.activePair.dataDirIdentity, () => new Error('ACTIVE_DATA_IDENTITY_INVALID'));
            identityStatus = 'VALID';
          } catch {
            identityStatus = 'INVALID';
          }
        }
        installation = {
          storeStatus: 'VALID',
          storeVersion: stored.storeVersion,
          storeRevision: stored.launcherControl.storeRevision,
          activePairRevision: stored.launcherControl.activePairRevision,
          operationalHealth: stored.launcherControl.operationalHealth,
          applicationBarrier: stored.launcherControl.applicationBarrier.mode,
          installationState: state.mode,
          currentOperationKind: stored.coordinatorPayload.currentOperation?.kind ?? null,
          activeExecutable: state.mode === 'ACTIVE' ? 'ACTIVE_EXECUTABLE' : null,
          activeData: state.mode === 'ACTIVE' ? 'ACTIVE_DATA' : null,
          stableRuntimeInventoryDigest: stored.launcherControl.stableRuntime.inventoryDigest,
          activePackageBuildIdentity: stored.storeVersion === 3 ? (stored.coordinatorPayload.activePackageIdentity?.buildIdentity ?? null) : null,
          trustPolicyFingerprint: stored.storeVersion === 3 ? (stored.coordinatorPayload.trustHighwater?.policyFingerprint ?? null) : null,
          identityStatus,
          errorCode: identityStatus === 'INVALID' ? 'ACTIVE_PAIR_IDENTITY_INVALID' : null,
        };
      }
    } catch {
      installation = { ...installation, storeStatus: 'INVALID', errorCode: 'LIFECYCLE_STORE_INVALID' };
    }
  }

  let service: DoctorReport['service'] = {
    definition: 'UNKNOWN',
    loaded: null,
    pid: null,
    errorCode: null,
  };
  if (options.lifecycle?.service !== undefined) {
    try {
      const installed = options.lifecycle.service.readInstalledDefinition();
      service = {
        definition: installed === null ? 'ABSENT' : installed === options.lifecycle.service.expectedDefinition ? 'MATCH' : 'MISMATCH',
        loaded: await options.lifecycle.service.isLoaded(),
        pid: await options.lifecycle.service.loadedPid(),
        errorCode: null,
      };
    } catch {
      service = { ...service, errorCode: 'SERVICE_OBSERVATION_FAILED' };
    }
  }

  let corePid: number | null = null;
  let port: number | null = null;
  let coreError: string | null = null;
  try {
    const descriptor = RuntimeDescriptorSchema.parse(
      JSON.parse(
        readUtf8RegularFileNoFollow(options.lifecycle?.runtimeDescriptorPath ?? join(diagnosticDataDir, RUNTIME_DESCRIPTOR_FILENAME), 64 * 1024).content,
      ),
    );
    try {
      process.kill(descriptor.pid, 0);
      // A reused pid is not proof: only a live liveness answer counts.
      await verifyCoreLiveness({
        port: descriptor.port,
        runtimeId: descriptor.runtimeId,
        timeoutMs: config.coreHealthProbeTimeoutMs.value,
      });
      corePid = descriptor.pid;
      port = descriptor.port;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        coreError = 'CORE_LIVENESS_FAILED';
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      coreError = 'RUNTIME_DESCRIPTOR_INVALID';
    }
  }

  const markers: Array<{ atMs: number; eventKind: string; errorCode: string }> = [];
  const gapErrors: string[] = [];
  const diagnosticsPath = join(diagnosticDataDir, DIAGNOSTICS_FILE);
  let diagnosticLines: string[] = [];
  try {
    diagnosticLines = readUtf8RegularFileNoFollow(diagnosticsPath, 512 * 1024).content.split('\n');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      gapErrors.push('GAP_MARKER_UNREADABLE');
    }
  }
  for (const line of diagnosticLines) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as {
        atMs?: number;
        eventKind?: string;
        errorCode?: string;
      };
      const atMs = RenderableUtcEpochMillisecondsSchema.safeParse(parsed.atMs);
      if (
        atMs.success &&
        typeof parsed.eventKind === 'string' &&
        CONTENT_FREE_CODE.test(parsed.eventKind) &&
        typeof parsed.errorCode === 'string' &&
        CONTENT_FREE_CODE.test(parsed.errorCode)
      ) {
        markers.push({ atMs: atMs.data, eventKind: parsed.eventKind, errorCode: parsed.errorCode });
      } else {
        markers.push({ atMs: 0, eventKind: 'UNKNOWN', errorCode: 'GAP_MARKER_CORRUPT' });
      }
    } catch {
      markers.push({ atMs: 0, eventKind: 'UNKNOWN', errorCode: 'GAP_MARKER_CORRUPT' });
    }
  }

  return {
    build: {
      coreVersion: (() => {
        try {
          return readInstalledCoreVersion();
        } catch {
          return null;
        }
      })(),
      nodeVersion: process.version,
      platform: process.platform,
      architecture: process.arch,
    },
    installation,
    service,
    coreRunning: corePid !== null,
    corePid,
    port,
    coreError,
    gapMarkerCount: markers.length,
    gapMarkerError: gapErrors.length === 0 ? null : gapErrors.join('; '),
    recentGapMarkers: markers.slice(-RECENT_LIMIT),
  };
}

export async function runDoctor(dataDir: string, options: DoctorOptions = {}): Promise<DoctorReport> {
  const cost = options.deep === true ? 'FULL' : 'SUMMARY';
  const receipt = await runDiagnosticChecks({
    registry: diagnosticRegistry,
    context: { offline: { readReport: () => collectDoctorFacts(dataDir, options) } },
    mode: 'OFFLINE',
    cost,
  });
  const check = receipt.checks.find((item) => item.checkId === 'OFFLINE_STATE');
  if (check === undefined || check.status === 'SKIPPED') throw new Error('OFFLINE_DIAGNOSTICS_FAILED');
  return {
    schema: 'OFFLINE_DIAGNOSTIC_REPORT_V1',
    registryVersion: DIAGNOSTIC_REGISTRY_VERSION,
    mode: 'OFFLINE',
    cost,
    status: check.status,
    reasonCode: check.reasonCode,
    ...OfflineReportFactsSchema.parse(check.facts),
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`status: ${report.status.toLowerCase()} (${report.reasonCode})`);
  lines.push(`installation: ${report.installation.storeStatus.toLowerCase()} (${report.installation.identityStatus.toLowerCase()})`);
  lines.push(`service: ${report.service.definition.toLowerCase()}${report.service.loaded === null ? '' : report.service.loaded ? ', loaded' : ', stopped'}`);
  lines.push(
    report.coreRunning
      ? `core: running (pid ${report.corePid}, port ${report.port})`
      : report.coreError === null
        ? 'core: not running'
        : `core: unknown/unhealthy (${report.coreError})`,
  );
  if (report.gapMarkerError !== null) {
    lines.push(
      report.gapMarkerCount === 0
        ? `connector gaps: unknown (${report.gapMarkerError})`
        : `connector gaps: ${report.gapMarkerCount} readable, additional records unavailable (${report.gapMarkerError})`,
    );
  } else if (report.gapMarkerCount === 0) {
    lines.push('connector gaps: none recorded');
  } else {
    lines.push(`connector gaps: ${report.gapMarkerCount} recorded (no content was stored)`);
    for (const marker of report.recentGapMarkers) {
      lines.push(`  - ${new Date(marker.atMs).toISOString()} ${marker.eventKind} ${marker.errorCode}`);
    }
    if (report.gapMarkerCount > report.recentGapMarkers.length) {
      lines.push(`  … and ${report.gapMarkerCount - report.recentGapMarkers.length} earlier`);
    }
  }
  return lines.join('\n');
}
