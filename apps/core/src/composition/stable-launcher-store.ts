import { isSupportedNodeVersion } from './node-runtime-policy.js';
import { createHash } from 'node:crypto';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import {
  INSTALLATION_LIFECYCLE_MAX_COORDINATOR_BYTES,
  INSTALLATION_LIFECYCLE_MAX_FILE_BYTES,
  INSTALLATION_LIFECYCLE_MAX_LAUNCHER_BYTES,
} from './installation-lifecycle-limits.js';
import type { InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { INSTALLATION_PROVENANCES } from './installation-provenance.js';

type LauncherControl = InstallationLifecyclePayload['launcherControl'];
type ActivePair = Extract<LauncherControl['installationState'], { mode: 'ACTIVE' }>['activePair'];

export class StableLauncherStoreInvalid extends Error {
  readonly code = 'STABLE_LAUNCHER_STORE_INVALID';
  constructor(detail: string) {
    super(`Sapilume stable launcher store is invalid: ${detail}`);
    this.name = 'StableLauncherStoreInvalid';
  }
}

const invalid = (detail: string): StableLauncherStoreInvalid => new StableLauncherStoreInvalid(detail);
const SHA256 = /^[0-9a-f]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function record(value: unknown, keys: readonly string[], name: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${name} is not an object`);
  const found = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (found.length !== expected.length || found.some((key, index) => key !== expected[index])) throw invalid(`${name} keys are not exact`);
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string, maximumBytes = 4096): string {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') < 1 || Buffer.byteLength(value, 'utf8') > maximumBytes)
    throw invalid(`${name} is not a bounded string`);
  return value;
}

function literal<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw invalid(`${name} is not a supported literal`);
  return value as T;
}

function integer(value: unknown, name: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > maximum) throw invalid(`${name} is not a nonnegative safe integer`);
  return value;
}

function digest(value: unknown, name: string): string {
  const found = text(value, name, 64);
  if (!SHA256.test(found)) throw invalid(`${name} is not a SHA-256 digest`);
  return found;
}

function uuid(value: unknown, name: string): string {
  const found = text(value, name, 36);
  if (!UUID.test(found)) throw invalid(`${name} is not a canonical UUID`);
  return found;
}

function rootIdentity(value: unknown, name: string): void {
  const root = record(value, ['schema', 'platform', 'canonicalPathSha256', 'deviceIdDecimal', 'inodeDecimal'], name);
  if (root['schema'] !== 'ROOT_IDENTITY_V1') throw invalid(`${name} schema is invalid`);
  literal(root['platform'], ['darwin', 'win32'], `${name}.platform`);
  digest(root['canonicalPathSha256'], `${name}.canonicalPathSha256`);
  for (const field of ['deviceIdDecimal', 'inodeDecimal'] as const) {
    if (typeof root[field] !== 'string' || !/^[1-9][0-9]*$/u.test(root[field])) throw invalid(`${name}.${field} is not canonical decimal`);
  }
}

function activePair(value: unknown, name: string): ActivePair {
  const pair = record(
    value,
    [
      'pairId',
      'executableGenerationId',
      'dataGenerationId',
      'activePairBindingId',
      'executableRoot',
      'executableRootIdentity',
      'dataDir',
      'dataDirIdentity',
      'entrypointRelative',
      'entrypointDigest',
      'uiRootRelative',
      'executableInventoryDigest',
      'buildIdentity',
      'provenance',
      'platform',
      'arch',
      'schemaFamily',
      'schemaVersion',
      'restoreEpoch',
    ],
    name,
  );
  uuid(pair['pairId'], `${name}.pairId`);
  uuid(pair['executableGenerationId'], `${name}.executableGenerationId`);
  uuid(pair['dataGenerationId'], `${name}.dataGenerationId`);
  text(pair['activePairBindingId'], `${name}.activePairBindingId`);
  text(pair['executableRoot'], `${name}.executableRoot`, 8192);
  rootIdentity(pair['executableRootIdentity'], `${name}.executableRootIdentity`);
  text(pair['dataDir'], `${name}.dataDir`, 8192);
  rootIdentity(pair['dataDirIdentity'], `${name}.dataDirIdentity`);
  text(pair['entrypointRelative'], `${name}.entrypointRelative`);
  digest(pair['entrypointDigest'], `${name}.entrypointDigest`);
  text(pair['uiRootRelative'], `${name}.uiRootRelative`);
  digest(pair['executableInventoryDigest'], `${name}.executableInventoryDigest`);
  text(pair['buildIdentity'], `${name}.buildIdentity`);
  literal(pair['provenance'], INSTALLATION_PROVENANCES, `${name}.provenance`);
  literal(pair['platform'], ['darwin', 'win32'], `${name}.platform`);
  literal(pair['arch'], ['x64', 'arm64'], `${name}.arch`);
  text(pair['schemaFamily'], `${name}.schemaFamily`);
  integer(pair['schemaVersion'], `${name}.schemaVersion`);
  integer(pair['restoreEpoch'], `${name}.restoreEpoch`);
  return pair as ActivePair;
}

function validateLauncherControl(value: unknown): LauncherControl {
  const control = record(
    value,
    [
      'schema',
      'storeRevision',
      'installationId',
      'operationalHealth',
      'applicationBarrier',
      'activePairRevision',
      'controlCenterPort',
      'stableRuntime',
      'stableLauncher',
      'installationState',
      'launcherView',
      'operationControl',
    ],
    'launcherControl',
  );
  if (control['schema'] !== 'STABLE_LAUNCHER_STORE_PROJECTION_V1') throw invalid('launcherControl schema is invalid');
  integer(control['storeRevision'], 'storeRevision');
  uuid(control['installationId'], 'installationId');
  literal(control['operationalHealth'], ['HEALTHY', 'REPAIR_REQUIRED'], 'operationalHealth');
  const barrier = record(control['applicationBarrier'], ['mode', 'revision', 'reason', 'sinceMs'], 'applicationBarrier');
  literal(barrier['mode'], ['OPEN', 'DRAINING', 'CLOSED'], 'applicationBarrier.mode');
  integer(barrier['revision'], 'applicationBarrier.revision');
  text(barrier['reason'], 'applicationBarrier.reason');
  integer(barrier['sinceMs'], 'applicationBarrier.sinceMs');
  integer(control['activePairRevision'], 'activePairRevision');
  integer(control['controlCenterPort'], 'controlCenterPort', 65535);
  if ((control['controlCenterPort'] as number) < 1) throw invalid('controlCenterPort is outside the valid range');
  const runtime = record(control['stableRuntime'], ['root', 'entrypointRelative', 'inventoryDigest', 'nodeVersion', 'platform', 'arch'], 'stableRuntime');
  text(runtime['root'], 'stableRuntime.root', 8192);
  text(runtime['entrypointRelative'], 'stableRuntime.entrypointRelative');
  digest(runtime['inventoryDigest'], 'stableRuntime.inventoryDigest');
  if (!isSupportedNodeVersion(runtime['nodeVersion'])) throw invalid('stableRuntime.nodeVersion is invalid');
  literal(runtime['platform'], ['darwin', 'win32'], 'stableRuntime.platform');
  literal(runtime['arch'], ['x64', 'arm64'], 'stableRuntime.arch');
  const launcher = record(control['stableLauncher'], ['path', 'digest', 'contractVersion'], 'stableLauncher');
  text(launcher['path'], 'stableLauncher.path', 8192);
  digest(launcher['digest'], 'stableLauncher.digest');
  if (launcher['contractVersion'] !== 1) throw invalid('stableLauncher.contractVersion is invalid');
  const state = record(control['installationState'], ['mode', 'activePair', 'retainedDataGeneration'], 'installationState');
  if (state['mode'] === 'ACTIVE') {
    activePair(state['activePair'], 'installationState.activePair');
    if (state['retainedDataGeneration'] !== null) throw invalid('active installation retains a second data owner');
  } else if (state['mode'] === 'LIFECYCLE_PREPARING') {
    if (state['activePair'] !== null || state['retainedDataGeneration'] !== null || control['launcherView'] !== null)
      throw invalid('baseline preparation has an active installation projection');
  } else if (state['mode'] === 'UNINSTALLED_DATA_RETAINED') {
    if (state['activePair'] !== null) throw invalid('retained installation has an active pair');
    const retained = record(
      state['retainedDataGeneration'],
      [
        'dataGenerationId',
        'activePairBindingId',
        'dataDir',
        'dataDirIdentity',
        'lastBuildIdentity',
        'provenance',
        'platform',
        'arch',
        'schemaFamily',
        'schemaVersion',
        'restoreEpoch',
      ],
      'retainedDataGeneration',
    );
    uuid(retained['dataGenerationId'], 'retainedDataGeneration.dataGenerationId');
    text(retained['activePairBindingId'], 'retainedDataGeneration.activePairBindingId');
    text(retained['dataDir'], 'retainedDataGeneration.dataDir', 8192);
    rootIdentity(retained['dataDirIdentity'], 'retainedDataGeneration.dataDirIdentity');
    text(retained['lastBuildIdentity'], 'retainedDataGeneration.lastBuildIdentity');
    literal(retained['provenance'], INSTALLATION_PROVENANCES, 'retainedDataGeneration.provenance');
    literal(retained['platform'], ['darwin', 'win32'], 'retainedDataGeneration.platform');
    literal(retained['arch'], ['x64', 'arm64'], 'retainedDataGeneration.arch');
    text(retained['schemaFamily'], 'retainedDataGeneration.schemaFamily');
    integer(retained['schemaVersion'], 'retainedDataGeneration.schemaVersion');
    integer(retained['restoreEpoch'], 'retainedDataGeneration.restoreEpoch');
    if (control['launcherView'] !== null) throw invalid('retained installation has a launcher view');
  } else if (state['mode'] === 'UNINSTALLED_DATA_DELETED') {
    if (state['activePair'] !== null || state['retainedDataGeneration'] !== null || control['launcherView'] !== null)
      throw invalid('deleted-data installation has runtime state');
  } else {
    throw invalid('installationState mode is invalid');
  }
  if (control['operationControl'] !== null) {
    const operation = record(control['operationControl'], ['operationId', 'kindToken', 'status', 'updatedAtMs'], 'operationControl');
    uuid(operation['operationId'], 'operationControl.operationId');
    if (typeof operation['kindToken'] !== 'string' || !/^[\x21-\x7e]{1,64}$/u.test(operation['kindToken']))
      throw invalid('operationControl.kindToken is invalid');
    literal(operation['status'], ['RUNNING', 'ROLLED_BACK', 'FAILED'], 'operationControl.status');
    integer(operation['updatedAtMs'], 'operationControl.updatedAtMs');
  }
  if (control['launcherView'] !== null) {
    const view = record(
      control['launcherView'],
      ['targetPair', 'previousPair', 'activationPhase', 'operationId', 'baseActivePairRevision', 'launchAttempt'],
      'launcherView',
    );
    activePair(view['targetPair'], 'launcherView.targetPair');
    if (view['previousPair'] !== null) activePair(view['previousPair'], 'launcherView.previousPair');
    literal(view['activationPhase'], ['PREPARED', 'ACTIVATING', 'RESTART_VERIFYING', 'ROLLING_BACK'], 'launcherView.activationPhase');
    uuid(view['operationId'], 'launcherView.operationId');
    integer(view['baseActivePairRevision'], 'launcherView.baseActivePairRevision', Number.MAX_SAFE_INTEGER - 2);
    if (view['launchAttempt'] !== null) {
      const attempt = record(view['launchAttempt'], ['attemptId', 'pairId', 'phase', 'state', 'startedAtMs'], 'launchAttempt');
      uuid(attempt['attemptId'], 'launchAttempt.attemptId');
      uuid(attempt['pairId'], 'launchAttempt.pairId');
      literal(attempt['phase'], ['TARGET', 'ROLLBACK_PREVIOUS'], 'launchAttempt.phase');
      if (attempt['state'] !== 'INTENT') throw invalid('launchAttempt.state is invalid');
      integer(attempt['startedAtMs'], 'launchAttempt.startedAtMs');
    }
  }
  const typed = control as LauncherControl;
  const typedState = typed.installationState;
  const typedView = typed.launcherView;
  if (typedView !== null) {
    if (
      typedState.mode !== 'ACTIVE' ||
      typed.applicationBarrier.mode !== 'CLOSED' ||
      typed.operationControl === null ||
      typed.operationControl.operationId !== typedView.operationId
    ) {
      throw invalid('launcherView is not bound to one closed active operation');
    }
    const active = typedState.activePair;
    const base = typedView.baseActivePairRevision;
    const revision = typed.activePairRevision;
    if (
      (typedView.activationPhase === 'PREPARED' || typedView.activationPhase === 'ACTIVATING') &&
      (typedView.previousPair === null || active.pairId !== typedView.previousPair.pairId || revision !== base || typedView.launchAttempt !== null)
    ) {
      throw invalid('pre-switch launcherView is inconsistent');
    }
    if (
      typedView.activationPhase === 'RESTART_VERIFYING' &&
      (active.pairId !== typedView.targetPair.pairId ||
        revision !== base + 1 ||
        (typedView.launchAttempt !== null && (typedView.launchAttempt.phase !== 'TARGET' || typedView.launchAttempt.pairId !== typedView.targetPair.pairId)))
    ) {
      throw invalid('target launcherView is inconsistent');
    }
    if (typedView.activationPhase === 'ROLLING_BACK') {
      if (typedView.previousPair === null) throw invalid('rollback launcherView has no previous pair');
      const beforeSwitch = active.pairId === typedView.targetPair.pairId && revision === base + 1 && typedView.launchAttempt === null;
      const afterSwitch =
        active.pairId === typedView.previousPair.pairId &&
        revision === base + 2 &&
        (typedView.launchAttempt === null ||
          (typedView.launchAttempt.phase === 'ROLLBACK_PREVIOUS' && typedView.launchAttempt.pairId === typedView.previousPair.pairId));
      if (!beforeSwitch && !afterSwitch) throw invalid('rollback launcherView is inconsistent');
    }
  }
  return typed;
}

export interface StableLauncherStoreView {
  readonly storeVersion: number;
  readonly launcherControl: LauncherControl;
  readonly coordinatorPayloadScj1: string;
}

/** Minimal cross-version reader: coordinatorPayload is retained as exact canonical bytes and never interpreted. */
export function readStableLauncherStore(content: string): StableLauncherStoreView {
  const outer = record(
    parseCanonicalJsonScj1(content, invalid, { maximumBytes: INSTALLATION_LIFECYCLE_MAX_FILE_BYTES }),
    ['schema', 'schemaVersion', 'payload', 'payloadSha256'],
    'outer',
  );
  if (outer['schema'] !== 'INSTALLATION_LIFECYCLE_FILE_V1' || outer['schemaVersion'] !== 1) throw invalid('outer schema is unsupported');
  const payload = record(outer['payload'], ['schema', 'storeVersion', 'launcherControl', 'coordinatorPayload'], 'payload');
  if (payload['schema'] !== 'INSTALLATION_LIFECYCLE_STORE') throw invalid('payload schema is unsupported');
  const storeVersion = integer(payload['storeVersion'], 'storeVersion');
  if (storeVersion < 1) throw invalid('storeVersion is unsupported');
  const payloadScj1 = canonicalJsonScj1(payload, invalid);
  if (digest(outer['payloadSha256'], 'payloadSha256') !== createHash('sha256').update(Buffer.from(payloadScj1, 'utf8')).digest('hex'))
    throw invalid('payload digest mismatch');
  const launcherScj1 = canonicalJsonScj1(payload['launcherControl'], invalid);
  const coordinatorPayloadScj1 = canonicalJsonScj1(
    record(payload['coordinatorPayload'], Object.keys(payload['coordinatorPayload'] as object), 'coordinatorPayload'),
    invalid,
  );
  if (Buffer.byteLength(launcherScj1, 'utf8') > INSTALLATION_LIFECYCLE_MAX_LAUNCHER_BYTES) throw invalid('launcherControl exceeds its byte budget');
  if (Buffer.byteLength(coordinatorPayloadScj1, 'utf8') > INSTALLATION_LIFECYCLE_MAX_COORDINATOR_BYTES)
    throw invalid('coordinatorPayload exceeds its byte budget');
  return Object.freeze({
    storeVersion,
    launcherControl: validateLauncherControl(payload['launcherControl']),
    coordinatorPayloadScj1,
  });
}

/** Re-encodes only launcherControl while embedding future coordinator bytes verbatim. */
export function encodeStableLauncherStore(view: StableLauncherStoreView, nextControl: LauncherControl): string {
  const validated = validateLauncherControl(nextControl);
  const launcherControlScj1 = canonicalJsonScj1(validated, invalid);
  if (Buffer.byteLength(launcherControlScj1, 'utf8') > INSTALLATION_LIFECYCLE_MAX_LAUNCHER_BYTES) throw invalid('launcherControl exceeds its byte budget');
  const payloadScj1 = [
    `{"coordinatorPayload":${view.coordinatorPayloadScj1}`,
    `,"launcherControl":${launcherControlScj1}`,
    ',"schema":"INSTALLATION_LIFECYCLE_STORE"',
    `,"storeVersion":${view.storeVersion}}`,
  ].join('');
  const payloadSha256 = createHash('sha256').update(Buffer.from(payloadScj1, 'utf8')).digest('hex');
  const outer = `{"payload":${payloadScj1},"payloadSha256":"${payloadSha256}","schema":"INSTALLATION_LIFECYCLE_FILE_V1","schemaVersion":1}`;
  if (Buffer.byteLength(outer, 'utf8') > INSTALLATION_LIFECYCLE_MAX_FILE_BYTES) throw invalid('outer exceeds its byte budget');
  const reopened = readStableLauncherStore(outer);
  if (reopened.coordinatorPayloadScj1 !== view.coordinatorPayloadScj1) throw invalid('coordinatorPayload bytes changed during launcher write');
  return outer;
}

export type StableLauncherTransition =
  | 'ADVANCE_PREPARED'
  | 'ACTIVATE_PREPARED_TARGET_WINDOWS'
  | 'ACTIVATE_TARGET'
  | 'WRITE_TARGET_INTENT'
  | 'HANDLE_TARGET_HARD_CRASH'
  | 'SWITCH_TO_PREVIOUS'
  | 'WRITE_PREVIOUS_INTENT'
  | 'HANDLE_PREVIOUS_HARD_CRASH';

export function applyStableLauncherTransition(input: {
  readonly control: LauncherControl;
  readonly transition: StableLauncherTransition;
  readonly nowMs: number;
  readonly attemptId?: string | undefined;
}): LauncherControl {
  const current = validateLauncherControl(input.control);
  const view = current.launcherView;
  const nextRevision = current.storeRevision + 1;
  if (!Number.isSafeInteger(nextRevision)) throw invalid('store revision overflow');
  const withView = (launcherView: NonNullable<LauncherControl['launcherView']>, patch: Partial<LauncherControl> = {}): LauncherControl => ({
    ...current,
    ...patch,
    storeRevision: nextRevision,
    launcherView,
  });
  let next: LauncherControl;
  switch (input.transition) {
    case 'ADVANCE_PREPARED':
      if (view?.activationPhase !== 'PREPARED') throw invalid('ADVANCE_PREPARED source is invalid');
      next = withView({ ...view, activationPhase: 'ACTIVATING' });
      break;
    case 'ACTIVATE_PREPARED_TARGET_WINDOWS':
      if (view?.activationPhase !== 'PREPARED') throw invalid('ACTIVATE_PREPARED_TARGET_WINDOWS source is invalid');
      next = withView(
        { ...view, activationPhase: 'RESTART_VERIFYING' },
        {
          activePairRevision: view.baseActivePairRevision + 1,
          installationState: { mode: 'ACTIVE', activePair: view.targetPair, retainedDataGeneration: null },
        },
      );
      break;
    case 'ACTIVATE_TARGET':
      if (view?.activationPhase !== 'ACTIVATING') throw invalid('ACTIVATE_TARGET source is invalid');
      next = withView(
        { ...view, activationPhase: 'RESTART_VERIFYING' },
        {
          activePairRevision: view.baseActivePairRevision + 1,
          installationState: { mode: 'ACTIVE', activePair: view.targetPair, retainedDataGeneration: null },
        },
      );
      break;
    case 'WRITE_TARGET_INTENT':
      if (view?.activationPhase !== 'RESTART_VERIFYING' || view.launchAttempt !== null || input.attemptId === undefined)
        throw invalid('WRITE_TARGET_INTENT source is invalid');
      uuid(input.attemptId, 'attemptId');
      next = withView({
        ...view,
        launchAttempt: {
          attemptId: input.attemptId,
          pairId: view.targetPair.pairId,
          phase: 'TARGET',
          state: 'INTENT',
          startedAtMs: input.nowMs,
        },
      });
      break;
    case 'HANDLE_TARGET_HARD_CRASH':
      if (view?.activationPhase !== 'RESTART_VERIFYING' || view.launchAttempt?.phase !== 'TARGET') throw invalid('HANDLE_TARGET_HARD_CRASH source is invalid');
      next =
        view.previousPair === null
          ? {
              ...current,
              storeRevision: nextRevision,
              launcherView: view,
              operationalHealth: 'REPAIR_REQUIRED',
              operationControl: { ...current.operationControl!, status: 'FAILED', updatedAtMs: input.nowMs },
            }
          : withView({ ...view, activationPhase: 'ROLLING_BACK', launchAttempt: null });
      break;
    case 'SWITCH_TO_PREVIOUS':
      if (
        view?.activationPhase !== 'ROLLING_BACK' ||
        view.previousPair === null ||
        current.installationState.mode !== 'ACTIVE' ||
        current.installationState.activePair.pairId !== view.targetPair.pairId
      )
        throw invalid('SWITCH_TO_PREVIOUS source is invalid');
      next = withView(view, {
        activePairRevision: view.baseActivePairRevision + 2,
        installationState: { mode: 'ACTIVE', activePair: view.previousPair, retainedDataGeneration: null },
      });
      break;
    case 'WRITE_PREVIOUS_INTENT':
      if (view?.activationPhase !== 'ROLLING_BACK' || view.previousPair === null || view.launchAttempt !== null || input.attemptId === undefined)
        throw invalid('WRITE_PREVIOUS_INTENT source is invalid');
      uuid(input.attemptId, 'attemptId');
      next = withView({
        ...view,
        launchAttempt: {
          attemptId: input.attemptId,
          pairId: view.previousPair.pairId,
          phase: 'ROLLBACK_PREVIOUS',
          state: 'INTENT',
          startedAtMs: input.nowMs,
        },
      });
      break;
    case 'HANDLE_PREVIOUS_HARD_CRASH':
      if (view?.activationPhase !== 'ROLLING_BACK' || view.launchAttempt?.phase !== 'ROLLBACK_PREVIOUS')
        throw invalid('HANDLE_PREVIOUS_HARD_CRASH source is invalid');
      next = {
        ...current,
        storeRevision: nextRevision,
        operationalHealth: 'REPAIR_REQUIRED',
        operationControl: { ...current.operationControl!, status: 'FAILED', updatedAtMs: input.nowMs },
      };
      break;
  }
  return validateLauncherControl(next);
}

export type StableLaunchDecision =
  | { readonly action: 'START_ACTIVE'; readonly pair: ActivePair }
  | {
      readonly action:
        | 'BARRIER_CLOSED_NO_ACTIVATION'
        | 'NOT_INSTALLED_DATA_RETAINED'
        | 'NOT_INSTALLED_DATA_DELETED'
        | 'HOLD_TRANSITION'
        | 'REPAIR_REQUIRED_HOLD';
    }
  | { readonly action: 'WRITE_TARGET_INTENT'; readonly pair: ActivePair }
  | { readonly action: 'TARGET_HARD_CRASH_ROLLBACK' | 'TARGET_HARD_CRASH_REPAIR_REQUIRED' }
  | { readonly action: 'SWITCH_TO_PREVIOUS'; readonly pair: ActivePair }
  | { readonly action: 'WRITE_PREVIOUS_INTENT'; readonly pair: ActivePair }
  | { readonly action: 'PREVIOUS_HARD_CRASH_REPAIR_REQUIRED' };

export function decideStableLaunch(control: LauncherControl): StableLaunchDecision {
  if (control.operationalHealth === 'REPAIR_REQUIRED') return { action: 'REPAIR_REQUIRED_HOLD' };
  const state = control.installationState;
  if (state.mode === 'LIFECYCLE_PREPARING') return { action: 'HOLD_TRANSITION' };
  if (state.mode === 'UNINSTALLED_DATA_RETAINED') return { action: 'NOT_INSTALLED_DATA_RETAINED' };
  if (state.mode === 'UNINSTALLED_DATA_DELETED') return { action: 'NOT_INSTALLED_DATA_DELETED' };
  const view = control.launcherView;
  if (view === null) {
    const resumableCoordinatorFinalization =
      control.applicationBarrier.mode === 'CLOSED' && control.operationControl !== null && ['RUNNING', 'ROLLED_BACK'].includes(control.operationControl.status);
    return control.applicationBarrier.mode === 'OPEN' || resumableCoordinatorFinalization
      ? { action: 'START_ACTIVE', pair: state.activePair }
      : { action: 'BARRIER_CLOSED_NO_ACTIVATION' };
  }
  if (view.activationPhase === 'PREPARED' || view.activationPhase === 'ACTIVATING') return { action: 'HOLD_TRANSITION' };
  if (view.activationPhase === 'RESTART_VERIFYING') {
    if (view.launchAttempt === null) return { action: 'WRITE_TARGET_INTENT', pair: view.targetPair };
    return view.previousPair === null ? { action: 'TARGET_HARD_CRASH_REPAIR_REQUIRED' } : { action: 'TARGET_HARD_CRASH_ROLLBACK' };
  }
  if (state.activePair.pairId === view.targetPair.pairId) return { action: 'SWITCH_TO_PREVIOUS', pair: view.previousPair! };
  if (view.launchAttempt === null) return { action: 'WRITE_PREVIOUS_INTENT', pair: view.previousPair! };
  return { action: 'PREVIOUS_HARD_CRASH_REPAIR_REQUIRED' };
}
