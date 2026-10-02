import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityLearningHttpFixture } from '../../test-support/capability-learning-http-fixture.js';
import { openDatabase } from '../../adapters/sqlite/database.js';
import { defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { MemoryPortableInventoryJournal, MemoryPortableRelationshipIndex } from '../../test-support/portable-archive-test-support.js';
import { restorePortableArchiveToStaging } from '../../composition/portable-staging-restore.js';
import { baselineReadModelPublication } from '../../composition/read-model-publication.js';

const roots: string[] = [],
  cores: RunningCore[] = [];
afterEach(async () => {
  for (const core of cores.splice(0).reverse()) await core.close();
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

it('excludes actual hidden cases, temporary B programs and private artifacts from encrypted portable restore', async () => {
  const f = await startCapabilityLearningHttpFixture(roots, cores),
    db = f.core.stack.db;
  await f.learn(await f.create());
  await f.generate();
  await f.train();
  const hidden = db.get<{ evaluation_id: string; case_id: string; input_json: string; oracle_json: string }>(
    "SELECT evaluation_id,case_id,input_json,oracle_json FROM ev_capability_cases WHERE split = 'VERIFICATION' ORDER BY case_id LIMIT 1",
  )!;
  const trialId = f.core.stack.capabilityTrialExecution.issueTrial({
    evaluationId: hidden.evaluation_id,
    caseId: hidden.case_id,
    arm: 'B',
    repeatIndex: 0,
  });
  const work = f.core.stack.action.work('MODEL');
  await work.executeClaim(work.claimDue(Date.now(), 1)[0]!, new AbortController().signal);
  await f.train();
  expect(db.get('SELECT state,output_source_id FROM ac_executions WHERE execution_id = ?', trialId)).toEqual({
    state: 'SUCCEEDED',
    output_source_id: null,
  });
  expect(db.get('SELECT temporary_method_json FROM ev_capability_trial_results WHERE execution_id = ?', trialId)).toMatchObject({
    temporary_method_json: expect.any(String),
  });
  expect(db.get('SELECT count(*) AS count FROM ev_capability_cases')).toEqual({ count: 38 });
  expect(db.get('SELECT count(*) AS count FROM ev_capability_trial_artifacts')).toEqual({ count: 2 });
  const publicContents = db
    .all<{ payload: Buffer }>('SELECT payload FROM se_content_objects WHERE payload IS NOT NULL')
    .map((row) => row.payload.toString('utf8'));
  const sources = db.get('SELECT count(*) AS count FROM se_sources');
  f.core.stack.portableArchive.startMaintenance(60_000);
  const nowMs = Date.now();
  const preview = await f.core.stack.portableArchive.createPreview({ nowMs, expiresAtMs: nowMs + 60_000 });
  const destinationPath = join(roots[0]!, 'private-experiment.sappa');
  await f.core.stack.portableArchive.export({
    operationId: preview.operationId,
    destinationPath,
    passphrase: 'synthetic portable passphrase',
    nowMs: Date.now(),
  });
  const target = openDatabase(join(roots[0]!, 'staging.sqlite'), 5000);
  runMigrations(target, defaultMigrationsDir);
  try {
    await restorePortableArchiveToStaging({
      database: target,
      readModelPublication: baselineReadModelPublication,
      chunks: [readFileSync(destinationPath)],
      passphrase: 'synthetic portable passphrase',
      inventory: new MemoryPortableInventoryJournal(),
      relationships: new MemoryPortableRelationshipIndex(),
      restoredAtMs: Date.now(),
      targetRestoreEpoch: 1,
      installation: {
        installationId: randomUUID(),
        controlCenterPort: 31415,
        dataGenerationId: randomUUID(),
        activePairBindingId: randomUUID(),
      },
    });
    for (const table of [
      'ev_capability_protocols',
      'ev_capability_cases',
      'ev_capability_trial_results',
      'ev_capability_trial_artifacts',
      'ev_capability_bodies',
      'ev_learning_attempts',
      'ev_training_artifacts',
      'ev_training_permits',
      'ev_model_attempts',
      'ac_executions',
      'dl_data_use_grants',
    ])
      expect(target.get(`SELECT count(*) AS count FROM ${table}`), table).toEqual({ count: 0 });
    expect(target.get('SELECT count(*) AS count FROM se_sources')).toEqual(sources);
    const restoredContents = target
      .all<{ payload: Buffer }>('SELECT payload FROM se_content_objects WHERE payload IS NOT NULL')
      .map((row) => row.payload.toString('utf8'));
    expect(restoredContents.sort()).toEqual(publicContents.sort());
    for (const content of restoredContents) {
      expect(content).not.toContain(hidden.input_json);
      expect(content).not.toContain(hidden.oracle_json);
      expect(content).not.toContain(hidden.case_id);
    }
    expect(target.all('PRAGMA foreign_key_check')).toEqual([]);
  } finally {
    target.close();
  }
}, 30_000);
