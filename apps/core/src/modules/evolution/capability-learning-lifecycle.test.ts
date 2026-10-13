import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { capabilityRuntimePlatformSupported } from '../../adapters/capability-runtime/quickjs-runtime.js';
import { captureCurrentSecurityState, reconcileRestoredDatabase } from '../../adapters/sqlite/backup-restore-support.js';
import { SqliteConfigurationRepository } from '../../adapters/sqlite/configuration-repository.js';
import { openDatabase } from '../../adapters/sqlite/database.js';
import { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import type { RunningCore, startCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { CAPABILITY_BUILD_PROMPT_VERSION } from './capability-build-model.js';
import { EvolutionConfiguration } from './evolution-configuration.js';

const productionStart = (await import('../../../dist/composition/root.js')).startCore as unknown as typeof startCore;
const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

describe.runIf(capabilityRuntimePlatformSupported)('P6 capability training lifecycle', () => {
  it.each(['RESERVED', 'SENT'] as const)('reopens actual Core at %s, counts the interrupted attempt and never replays possibly sent work', async (phase) => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const { attempt } = await f.learn(await f.create());
    const claim = f.core.stack.capabilityLearning.claimDue(Date.now(), 1)[0]!;
    const db = f.core.stack.db;
    const repository = new SqliteEvolutionRepository(db, new EvolutionConfiguration(new SqliteConfigurationRepository(db)));
    const attemptId = randomUUID();
    repository.reserveModelAttempt(
      {
        attemptId,
        workId: claim.workId,
        claimToken: claim.claimToken,
        unitKey: attempt.learningAttemptId,
        arm: 'PROPOSAL',
        ownerKind: 'EV_WORK' as const,
        callKind: 'CAPABILITY_BUILD',
        roundNo: 1,
        ordinal: 1,
        profileId: f.active.profileId,
        profileGeneration: f.active.generation,
        permissionId: f.remoteGrant.permissionId,
        permissionGeneration: f.remoteGrant.generation,
        destinationFingerprint: f.active.destinationFingerprint,
        budgetRevision: repository.currentModelBudgetRevision(),
      },
      Date.now(),
      () => true,
    );
    if (phase === 'SENT') repository.sendModelAttempt(attemptId, claim.claimToken, Date.now(), () => true);
    await f.core.close();
    cores.splice(cores.indexOf(f.core), 1);
    const root = roots.at(-1)!;
    const reopened = await productionStart({
      dataDir: join(root, 'data'),
      uiDir: join(root, 'ui'),
      platform: f.platform,
      port: await freePort(),
      autoOpen: false,
      modelTransport: f.transport,
      ...ISOLATED_AGENT_PROBES,
    });
    cores.push(reopened);
    await reopened.stack.stopBackgroundWork();
    await reopened.stack.durableWorkRunner.runDueNow({ lanes: ['MODEL'] });
    expect(reopened.stack.capabilityLearning.read(attempt.learningAttemptId)?.state).toBe(phase === 'SENT' ? 'INTERRUPTED_UNKNOWN' : 'TRAINING');
    expect(f.requests).toHaveLength(phase === 'SENT' ? 0 : 1);
    expect(reopened.stack.db.get('SELECT state FROM ev_model_attempts WHERE attempt_id = ?', attemptId)).toEqual({
      state: phase === 'SENT' ? 'UNKNOWN' : 'FAILED',
    });
    expect(reopened.stack.db.get('SELECT budget_attempts FROM ev_programme')).toEqual({ budget_attempts: phase === 'SENT' ? 1 : 2 });
    expect(reopened.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
    if (phase === 'SENT') {
      expect(
        reopened.stack.capabilityLearning.cancel(attempt.learningAttemptId, reopened.stack.capabilityLearning.read(attempt.learningAttemptId)!.revision)?.state,
      ).toBe('CANCELLED');
      expect(reopened.stack.capabilityLearning.claimDue(Date.now(), 1)).toEqual([]);
    }
  });

  it.each(['unchanged', 'replaced', 'deleted-source'] as const)(
    'restores a real backup with a %s model, invalidates training and preserves billing without resending',
    async (route) => {
      const f = await startCapabilityLearningHttpFixture(roots, cores);
      const { attempt } = await f.learn(await f.create());
      await f.generate();
      await f.train();
      f.core.stack.evolution.configure({
        commandId: randomUUID(),
        expectedRevision: f.core.stack.evolution.summary().revision,
        mode: 'LEARNING_PAUSED',
        remoteAttemptBudget: 0,
      });
      const path = join(roots.at(-1)!, 'training-backup.sqlite');
      await f.core.stack.db.backup(path);
      if (route === 'deleted-source') {
        const source = f.core.stack.db.get<{ source_id: string; source_generation: number }>(
          'SELECT source_id, source_generation FROM ev_learning_source_refs ORDER BY ordinal LIMIT 1',
        )!;
        f.core.stack.sourceDeletionCommands.request({ sourceId: source.source_id, expectedSourceGeneration: source.source_generation });
      }
      const staging = openDatabase(path, 5000);
      try {
        const installationId = staging.get<{ installation_id: string }>('SELECT installation_id FROM app_installations')!.installation_id;
        const snapshot = captureCurrentSecurityState(f.core.stack.db)!;
        const current =
          route !== 'replaced'
            ? snapshot
            : {
                ...snapshot,
                modelProfiles: snapshot.modelProfiles.map((row) => ({ ...row, profile_id: 'current-other-model' })),
                modelRoleActivation: snapshot.modelRoleActivation.map((row) => ({
                  ...row,
                  manual_base_profile_id: row['manual_base_profile_id'] === null ? null : 'current-other-model',
                })),
              };
        reconcileRestoredDatabase({ staging, current, installationId, controlCenterPort: f.core.port });
        expect(staging.get('SELECT profile_id, input_tokens, output_tokens FROM ev_model_attempts')).toEqual({
          profile_id: f.active.profileId,
          input_tokens: 100,
          output_tokens: 40,
        });
        if (route === 'replaced')
          expect(
            staging.get('SELECT state, credential_ref, capability_fingerprint FROM uc_cognition_model_profiles WHERE profile_id = ?', f.active.profileId),
          ).toEqual({ state: 'retired', credential_ref: null, capability_fingerprint: null });
        expect(staging.get('SELECT state, reason_code FROM ev_learning_attempts WHERE learning_attempt_id = ?', attempt.learningAttemptId)).toEqual({
          state: 'INVALIDATED',
          reason_code: 'RESTORED_EPOCH_CHANGED',
        });
        expect(staging.get('SELECT count(*) AS count FROM ev_training_artifacts')).toEqual({ count: 0 });
        if (route === 'deleted-source')
          expect(staging.get('SELECT manifest_json, content_state FROM ev_capability_bodies')).toEqual({ manifest_json: null, content_state: 'CLEARED' });
        expect(staging.get('SELECT output_artifact_ref FROM ac_executions')).toEqual({ output_artifact_ref: null });
        expect(new EvolutionConfiguration(new SqliteConfigurationRepository(staging)).read()).toMatchObject({
          mode: 'ARRANGE_ONLY',
          canUseValidated: false,
          remoteAttemptBudget: 0,
        });
        expect(staging.all('PRAGMA foreign_key_check')).toEqual([]);
        expect(f.requests).toHaveLength(1);
      } finally {
        staging.close();
      }
    },
  );

  it('uses the exact typed builder for synthetic profile preview and rejects a changed generation before calling it', async () => {
    const f = await startCapabilityLearningHttpFixture(roots, cores);
    const preview = await f.core.stack.modelProfiles.previewModelPurpose({
      purpose: 'CAPABILITY_BUILD',
      profileId: f.active.profileId,
      expectedGeneration: f.active.generation,
    });
    expect(preview).toMatchObject({ kind: 'BUILT', title: 'Synthetic evidence count', nodeCount: 3, programCount: 1 });
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({
      promptVersion: CAPABILITY_BUILD_PROMPT_VERSION,
      evidence: [{ quote: 'Synthetic training observation: values 3 and 5. No real user content.' }],
    });
    await expect(
      f.core.stack.modelProfiles.previewModelPurpose({
        purpose: 'CAPABILITY_BUILD',
        profileId: f.active.profileId,
        expectedGeneration: f.active.generation + 1,
      }),
    ).rejects.toThrow();
    expect(f.requests).toHaveLength(1);
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM ev_learning_attempts')).toEqual({ count: 0 });
    expect(f.core.stack.db.get('SELECT count(*) AS count FROM se_sources')).toEqual({ count: 0 });
  });
});
