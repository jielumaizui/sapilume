import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { installationLifecycleStoreCodec } from './installation-lifecycle-store.js';
import { applyStableLauncherTransition, decideStableLaunch, encodeStableLauncherStore, readStableLauncherStore } from './stable-launcher-store.js';

function futureStore(root: string): string {
  const current = lifecyclePayloadFixture(root, 'ACTIVE');
  if (current.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
  const payload = {
    schema: 'INSTALLATION_LIFECYCLE_STORE',
    storeVersion: 3,
    launcherControl: {
      ...current.launcherControl,
      installationState: {
        ...current.launcherControl.installationState,
        activePair: { ...current.launcherControl.installationState.activePair, provenance: 'TEST_SIGNED_ISOLATED' },
      },
    },
    coordinatorPayload: {
      schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V3',
      activePackageIdentity: { future: 'opaque' },
      packageHighwaters: ['opaque'],
      trustHighwater: { opaque: true },
    },
  };
  const payloadBytes = canonicalJsonScj1(payload);
  return canonicalJsonScj1({
    schema: 'INSTALLATION_LIFECYCLE_FILE_V1',
    schemaVersion: 1,
    payload,
    payloadSha256: createHash('sha256').update(Buffer.from(payloadBytes, 'utf8')).digest('hex'),
  });
}

describe('stable launcher store projection', () => {
  it('starts only a normal active pair behind an open admission barrier', () => {
    const payload = lifecyclePayloadFixture('/tmp/lifecycle', 'ACTIVE');
    const view = readStableLauncherStore(installationLifecycleStoreCodec.encode(payload));

    expect(view.storeVersion).toBe(2);
    expect(decideStableLaunch(view.launcherControl)).toEqual({
      action: 'START_ACTIVE',
      pair: payload.launcherControl.installationState.mode === 'ACTIVE' ? payload.launcherControl.installationState.activePair : null,
    });
  });

  it('does not start retained data or a closed normal pair', () => {
    const retained = lifecyclePayloadFixture('/tmp/lifecycle');
    const retainedView = readStableLauncherStore(installationLifecycleStoreCodec.encode(retained));
    expect(decideStableLaunch(retainedView.launcherControl)).toEqual({ action: 'NOT_INSTALLED_DATA_RETAINED' });
    const deletedView = readStableLauncherStore(
      installationLifecycleStoreCodec.encode({
        ...retained,
        launcherControl: {
          ...retained.launcherControl,
          installationState: { mode: 'UNINSTALLED_DATA_DELETED', activePair: null, retainedDataGeneration: null },
        },
      }),
    );
    expect(decideStableLaunch(deletedView.launcherControl)).toEqual({ action: 'NOT_INSTALLED_DATA_DELETED' });

    const active = lifecyclePayloadFixture('/tmp/lifecycle', 'ACTIVE');
    const activeView = readStableLauncherStore(
      installationLifecycleStoreCodec.encode({
        ...active,
        launcherControl: {
          ...active.launcherControl,
          applicationBarrier: { ...active.launcherControl.applicationBarrier, mode: 'CLOSED' },
        },
      }),
    );
    expect(decideStableLaunch(activeView.launcherControl)).toEqual({ action: 'BARRIER_CLOSED_NO_ACTIVATION' });
  });

  it('holds every launch path after the canonical store requires repair', () => {
    const active = lifecyclePayloadFixture('/tmp/lifecycle', 'ACTIVE');
    expect(decideStableLaunch({ ...active.launcherControl, operationalHealth: 'REPAIR_REQUIRED' })).toEqual({
      action: 'REPAIR_REQUIRED_HOLD',
    });
  });

  it('accepts a future coordinator only as bounded opaque canonical bytes', () => {
    const view = readStableLauncherStore(futureStore('/tmp/lifecycle'));
    expect(view.storeVersion).toBe(3);
    expect(view.coordinatorPayloadScj1).toContain('INSTALLATION_LIFECYCLE_COORDINATOR_V3');
    expect(view.coordinatorPayloadScj1).toContain('trustHighwater');
    const rewritten = readStableLauncherStore(
      encodeStableLauncherStore(view, {
        ...view.launcherControl,
        storeRevision: 1,
        operationalHealth: 'REPAIR_REQUIRED',
      }),
    );
    expect(rewritten.coordinatorPayloadScj1).toBe(view.coordinatorPayloadScj1);
  });

  it('applies only the frozen pair activation transitions', () => {
    const payload = lifecyclePayloadFixture('/tmp/lifecycle', 'ACTIVE');
    if (payload.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('fixture is not active');
    const previousPair = payload.launcherControl.installationState.activePair;
    const executableGenerationId = randomUUID();
    const dataGenerationId = randomUUID();
    const targetPair = {
      ...previousPair,
      pairId: randomUUID(),
      executableGenerationId,
      dataGenerationId,
      executableRoot: `/tmp/lifecycle/generations/executable/${executableGenerationId}`,
      dataDir: `/tmp/lifecycle/generations/data/${dataGenerationId}`,
      activePairBindingId: 'target-binding',
    };
    const operationId = randomUUID();
    const prepared = {
      ...payload.launcherControl,
      applicationBarrier: { ...payload.launcherControl.applicationBarrier, mode: 'CLOSED' as const },
      operationControl: { operationId, kindToken: 'INSTALL', status: 'RUNNING' as const, updatedAtMs: 1 },
      launcherView: {
        targetPair,
        previousPair,
        activationPhase: 'PREPARED' as const,
        operationId,
        baseActivePairRevision: 0,
        launchAttempt: null,
      },
    };
    const activating = applyStableLauncherTransition({ control: prepared, transition: 'ADVANCE_PREPARED', nowMs: 2 });
    const target = applyStableLauncherTransition({ control: activating, transition: 'ACTIVATE_TARGET', nowMs: 3 });
    const atomicTarget = applyStableLauncherTransition({ control: prepared, transition: 'ACTIVATE_PREPARED_TARGET_WINDOWS', nowMs: 2 });
    expect({ ...atomicTarget, storeRevision: target.storeRevision }).toEqual(target);
    expect(() => applyStableLauncherTransition({ control: activating, transition: 'ACTIVATE_PREPARED_TARGET_WINDOWS', nowMs: 3 })).toThrow('source is invalid');
    const attempted = applyStableLauncherTransition({
      control: target,
      transition: 'WRITE_TARGET_INTENT',
      nowMs: 4,
      attemptId: randomUUID(),
    });
    const rollingBack = applyStableLauncherTransition({
      control: attempted,
      transition: 'HANDLE_TARGET_HARD_CRASH',
      nowMs: 5,
    });
    const previous = applyStableLauncherTransition({
      control: rollingBack,
      transition: 'SWITCH_TO_PREVIOUS',
      nowMs: 6,
    });

    expect(previous).toMatchObject({
      storeRevision: 5,
      activePairRevision: 2,
      installationState: { mode: 'ACTIVE', activePair: { pairId: previousPair.pairId } },
      launcherView: { activationPhase: 'ROLLING_BACK' },
    });
    expect(() => applyStableLauncherTransition({ control: previous, transition: 'ACTIVATE_TARGET', nowMs: 7 })).toThrow('source is invalid');
  });

  it('rejects unknown launcher projection fields even when the outer digest is recomputed', () => {
    const current = lifecyclePayloadFixture('/tmp/lifecycle', 'ACTIVE');
    const payload = { ...current, launcherControl: { ...current.launcherControl, fallbackDataDir: '/tmp/legacy' } };
    const payloadBytes = canonicalJsonScj1(payload);
    const bytes = canonicalJsonScj1({
      schema: 'INSTALLATION_LIFECYCLE_FILE_V1',
      schemaVersion: 1,
      payload,
      payloadSha256: createHash('sha256').update(Buffer.from(payloadBytes, 'utf8')).digest('hex'),
    });
    expect(() => readStableLauncherStore(bytes)).toThrow('launcherControl keys are not exact');
  });
});
