import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunningCore } from '../../composition/root.js';
import { startCapabilityHttpFixture } from '../../test-support/capability-http-fixture.js';
import { openDatabase, type SqliteDatabase } from '../../adapters/sqlite/database.js';
import { defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { MemoryPortableInventoryJournal } from '../../test-support/portable-archive-test-support.js';
import { restorePortableArchiveToStaging } from '../../composition/portable-staging-restore.js';
import { baselineReadModelPublication } from '../../composition/read-model-publication.js';
import { SqliteSourceEvidenceRepository } from '../../adapters/sqlite/source-evidence-repository.js';
import { SqliteSourceEvidencePortableExportRepository } from '../../adapters/sqlite/source-evidence-portable-export-repository.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { startCapabilityLearningHttpFixture, syntheticCapabilityBuild } from '../../test-support/capability-learning-http-fixture.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { readAnalysisResult } from './analysis-result.js';
import { SqlitePortableArchiveRelationshipIndex } from '../../adapters/sqlite/portable-archive-relationship-index.js';
import { SqlitePortableArchiveOperationRepository } from '../../adapters/sqlite/portable-archive-operation-repository.js';
import { PortableArchiveExportCoordinator } from '../../composition/portable-archive-export.js';
import { parsePortableCapabilityProvenance } from '../../composition/portable-capability-source-semantic.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { ApplicationAdmissionGate } from '../../support/request-quiescence.js';
import { DurableWorkRunner } from '../../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../../support/durable-work/owner-work-registry.js';
import type { ProblemSourceRef } from '../cognition/problem-thread.js';
const { SourceCapabilityOutput: ProductionOutput } = await import('../../../dist/modules/source-evidence/source-capability-output.js');
const roots: string[] = [];
const cores: RunningCore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const core of cores.splice(0)) await core.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function outputFixture(mode: 'BASELINE' | 'HISTORICAL_INFER' | 'COMPOSED') {
  if (mode === 'COMPOSED') {
    const fixture = await startCapabilityHttpFixture(roots, cores);
    const stack = fixture.core.stack;
    const refs = Array.from({ length: 24 }, (_, i) => {
      const sourceId = stack.sourceEvidence.runFeedback.allocateSourceId();
      const id = randomUUID();
      const record = stack.sourceEvidence.runFeedback.record({
        sourceId,
        userId: stack.userControl.getState().userId,
        commandId: id,
        judgmentStandardCommandId: id,
        text: `Synthetic primary input ${i}`,
        permissionGeneration: 1,
        fingerprint: `composed-input-${i}`,
      }).record;
      return { sourceId, sourceRevisionId: record.sourceRevisionId, evidenceSpanId: record.evidenceSpanId };
    });
    const first = stack.capabilityCommands.createProblem('WORKSHOP', {
      requestId: randomUUID(),
      question: 'What changed in these synthetic records?',
      sourceRefs: refs.slice(0, 20),
    });
    const accepted = stack.capabilityCommands.acceptTask('WORKSHOP', {
      requestId: randomUUID(),
      problemId: first.problemId,
      method: 'AUTO',
      inputRefs: refs.slice(0, 20),
    });
    await fixture.run(8);
    const status = stack.capabilityCommands.readStatus('WORKSHOP', accepted.executionId)!;
    expect(status.state).toBe('SUCCEEDED');
    const firstOutput = status.output!;
    const secondRefs = [
      { sourceId: firstOutput.sourceId, sourceRevisionId: firstOutput.sourceRevisionId, evidenceSpanId: firstOutput.evidenceSpanId },
      ...refs.slice(20),
    ];
    const problem = stack.capabilityCommands.createProblem('WORKSHOP', {
      requestId: randomUUID(),
      question: 'How do the new records refine the earlier output?',
      sourceRefs: secondRefs,
    });
    const task = stack.capabilityCommands.acceptTask('WORKSHOP', {
      requestId: randomUUID(),
      problemId: problem.problemId,
      method: 'AUTO',
      inputRefs: secondRefs,
    });
    await fixture.run(8);
    expect(stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)?.state).toBe('SUCCEEDED');
    return { fixture, problem, task };
  }
  if (mode === 'BASELINE') {
    const fixture = await startCapabilityHttpFixture(roots, cores),
      problem = await fixture.create();
    const task = await fixture.accept(problem.problemId);
    await fixture.run();
    return { fixture, problem, task };
  }
  const fixture = await startCapabilityLearningHttpFixture(
    roots,
    cores,
    async () => {
      const base = syntheticCapabilityBuild();
      return {
        ...base,
        specification: {
          ...base.specification,
          programs: [],
          workflow: [
            { nodeId: 1, kind: 'read_evidence', next: 2 },
            {
              nodeId: 2,
              kind: 'infer',
              input: { nodeId: 1 },
              instruction: 'Return a synthetic count hypothesis.',
              outputSchemaJson: base.specification.outputSchemaJson,
              next: 3,
            },
            { nodeId: 3, kind: 'emit_result', input: { nodeId: 2 }, next: null },
          ],
        },
      };
    },
    undefined,
    undefined,
    async (request) => {
      const input = JSON.parse(request.inputJson) as { evidence: { alias: string }[] };
      return { count: input.evidence.length, aliases: input.evidence.map((item) => item.alias) };
    },
  );
  const { core, active } = fixture;
  core.stack.dataLifecycle.grantUse({
    useKind: 'MODEL_PROCESSING',
    userId: core.stack.userControl.getState().userId,
    scope: exactDataUseScope({
      processingLocation: 'REMOTE',
      provider: active.profileId,
      profileGeneration: active.generation,
      modelRole: 'LLM',
      modelPurpose: 'PROBLEM_ANALYSIS',
      destinationFingerprint: active.destinationFingerprint,
    }),
  });
  const { attempt } = await fixture.learn(await fixture.create(), randomUUID(), 90);
  await fixture.generate();
  await fixture.train();
  const row = core.stack.db.get<{ candidate_id: string; evaluation_id: string }>(
    'SELECT candidate_id,evaluation_id FROM ev_learning_attempts WHERE learning_attempt_id = ?',
    attempt.learningAttemptId,
  )!;
  // Engineering-only qualification; the synthetic model and historical format establish no capability benefit.
  core.stack.db.run(
    "UPDATE ev_evaluations SET state = 'PASS',result_json = ? WHERE evaluation_id = ?",
    JSON.stringify({ state: 'QUALIFIED', reasonCode: 'SYNTHETIC_HISTORICAL_PORTABLE' }),
    row.evaluation_id,
  );
  const activation = await fixture.post(`/api/v1/improvements/capabilities/${row.candidate_id}/activate`, {
    commandId: randomUUID(),
    evaluationId: row.evaluation_id,
    expectedSlotRevision: 0,
    expectedUcChoiceRevision: 0,
  });
  expect(activation.status, activation.body).toBe(200);
  const problem = await fixture.create();
  const accepted = await fixture.post('/api/v1/capability-executions', {
    requestId: randomUUID(),
    problemId: problem.problemId,
    inputRefs: [],
    method: JSON.parse(activation.body).capabilityId,
  });
  expect(accepted.status, accepted.body).toBe(202);
  const task = JSON.parse(accepted.body) as { executionId: string };
  const record = ProductionOutput.prototype.record;
  vi.spyOn(ProductionOutput.prototype, 'record').mockImplementationOnce(function (this: InstanceType<typeof ProductionOutput>, input) {
    const result = readAnalysisResult(input.text)!;
    result.claims[0]!.kind = 'COMPUTED';
    result.claims[0]!.computationStepRef = `${task.executionId}:2`;
    return record.call(this, { ...input, text: JSON.stringify(result) });
  });
  for (let index = 0; index < 3; index += 1) {
    let work = core.stack.action.work('MAINTENANCE'),
      claim = work.claimDue(Date.now(), 1)[0];
    if (claim === undefined) {
      work = core.stack.action.work('MODEL');
      claim = work.claimDue(Date.now(), 1)[0];
    }
    expect(claim?.workId).toBe(task.executionId);
    await work.executeClaim(claim!, new AbortController().signal);
  }
  expect(core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)?.analysisResult?.claims[0]).toMatchObject({
    kind: 'HYPOTHESIS',
    computationStepRef: null,
  });
  return { fixture, problem, task };
}

async function reexportRestored(database: SqliteDatabase) {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-composed-reexport-'));
  roots.push(root);
  const destinationPath = join(root, 'composed.sappa');
  const gate = new ApplicationAdmissionGate();
  const store = new SqlitePortableArchiveOperationRepository(database);
  const coordinator = new PortableArchiveExportCoordinator({
    liveDatabase: database,
    operationStore: store,
    admissionGate: gate,
    durableWorkRunner: new DurableWorkRunner({
      registry: new OwnerWorkRegistry(),
      admissionGate: gate,
      lanes: { CAPTURE: { claimLimit: 1, concurrency: 1 }, MODEL: { claimLimit: 1, concurrency: 1 }, MAINTENANCE: { claimLimit: 1, concurrency: 1 } },
      onUnexpectedFailure: () => undefined,
    }),
    dataDir: dirname(database.all<{ name: string; file: string }>('PRAGMA database_list').find((row) => row.name === 'main')!.file),
    sqliteBusyTimeoutMs: 1_000,
    nowMs: Date.now,
  });
  try {
    const nowMs = Date.now();
    const preview = await coordinator.createPreview({ nowMs, expiresAtMs: nowMs + 60_000 });
    await coordinator.export({ operationId: preview.operationId, destinationPath, passphrase: 'synthetic portable passphrase', nowMs: Date.now() });
    expect(store.find(preview.operationId)).toMatchObject({ state: 'COMPLETED', cleanupState: 'RELEASED' });
  } finally {
    await coordinator.stop();
  }
}

async function rejectsInvalidLineage(core: RunningCore, output: ProblemSourceRef, inputRefs: readonly ProblemSourceRef[]) {
  const db = core.stack.db;
  const parent = db.get<{ source_id: string; input_refs_json: string }>(
    'SELECT source_id,input_refs_json FROM se_capability_output_receipts WHERE source_id <> ?',
    output.sourceId,
  )!;
  const parentRefs = JSON.parse(parent.input_refs_json) as ProblemSourceRef[];
  const saved = db.get<{ input_refs_json: string }>('SELECT input_refs_json FROM se_capability_output_receipts WHERE source_id = ?', output.sourceId)!;
  const cases = [
    { name: 'missing-ancestor', refs: inputRefs.filter((ref) => ref.evidenceSpanId !== parentRefs[0]!.evidenceSpanId) },
    { name: 'wrong-source', refs: inputRefs.map((ref, i) => (i === 0 ? { ...ref, sourceId: randomUUID() } : ref)) },
    { name: 'wrong-revision', refs: inputRefs.map((ref, i) => (i === 0 ? { ...ref, sourceRevisionId: randomUUID() } : ref)) },
    { name: 'wrong-span', refs: inputRefs.map((ref, i) => (i === 0 ? { ...ref, evidenceSpanId: randomUUID() } : ref)) },
    { name: 'duplicate', refs: [...inputRefs, inputRefs[0]!] },
    { name: 'self-reference', refs: [...inputRefs, output] },
    { name: 'cycle', refs: inputRefs },
  ];
  for (const test of cases) {
    const operationId = randomUUID();
    const destinationPath = join(roots[0]!, `invalid-${test.name}.sappa`);
    db.run('UPDATE se_capability_output_receipts SET input_refs_json = ? WHERE source_id = ?', JSON.stringify(test.refs), output.sourceId);
    if (test.name === 'cycle')
      db.run('UPDATE se_capability_output_receipts SET input_refs_json = ? WHERE source_id = ?', JSON.stringify([...parentRefs, output]), parent.source_id);
    let failure: unknown;
    try {
      const nowMs = Date.now();
      await core.stack.portableArchive.createPreview({ operationId, nowMs, expiresAtMs: nowMs + 60_000 });
      await core.stack.portableArchive.export({ operationId, destinationPath, passphrase: 'synthetic portable passphrase', nowMs: Date.now() });
    } catch (error) {
      failure = error;
    } finally {
      db.run('UPDATE se_capability_output_receipts SET input_refs_json = ? WHERE source_id = ?', saved.input_refs_json, output.sourceId);
      db.run('UPDATE se_capability_output_receipts SET input_refs_json = ? WHERE source_id = ?', parent.input_refs_json, parent.source_id);
    }
    expect(failure, test.name).toMatchObject({ code: 'PORTABLE_ARCHIVE_CUT_FAILED' });
    expect(new SqlitePortableArchiveOperationRepository(db).find(operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'RELEASED' });
    expect(existsSync(destinationPath)).toBe(false);
    expect(existsSync(join(roots[0]!, `.sapilume-${operationId}.sappa-staging`))).toBe(false);
  }
}

it.each(['BASELINE', 'HISTORICAL_INFER', 'COMPOSED'] as const)(
  'roundtrips an actual generated Source and exact derivation metadata through encrypted portable export/restore without authority (%s)',
  async (mode) => {
    const { fixture, problem, task } = await outputFixture(mode);
    const output = fixture.core.stack.capabilityCommands.readStatus('WORKSHOP', task.executionId)!.output!;
    const original = [...new SqliteSourceEvidencePortableExportRepository(fixture.core.stack.db).sources()].find(
      (source) => source.sourceId === output.sourceId,
    )!;
    const contentSql = `SELECT content.sha256,content.payload FROM se_content_objects AS content
    JOIN se_source_revisions AS revision ON revision.content_id = content.content_id WHERE revision.source_revision_id = ?`;
    const originalContent = fixture.core.stack.db.get<{ sha256: string; payload: Buffer }>(contentSql, output.sourceRevisionId)!;
    if (mode === 'COMPOSED') {
      const provenance = parsePortableCapabilityProvenance(original.capabilityProvenance);
      expect(provenance.inputRefs.length).toBeLessThanOrEqual(64);
      expect(Buffer.byteLength(canonicalJsonScj1(provenance))).toBeGreaterThan(4096);
    }
    if (mode === 'HISTORICAL_INFER')
      expect(readAnalysisResult(originalContent.payload.toString('utf8'))!.claims[0]).toMatchObject({
        kind: 'COMPUTED',
        computationStepRef: `${task.executionId}:2`,
      });
    fixture.core.stack.portableArchive.startMaintenance(60_000);
    const nowMs = Date.now();
    const preview = await fixture.core.stack.portableArchive.createPreview({ nowMs, expiresAtMs: nowMs + 60_000 });
    const destinationPath = join(roots[0]!, 'generated-analysis.sappa');
    await fixture.core.stack.portableArchive.export({
      operationId: preview.operationId,
      destinationPath,
      passphrase: 'synthetic portable passphrase',
      nowMs: Date.now(),
    });
    const target = openDatabase(join(roots[0]!, 'staging.sqlite'), 5000);
    runMigrations(target, defaultMigrationsDir);
    const scratch = join(roots[0]!, 'action-restore-relations.sqlite');
    writeFileSync(scratch, '', { mode: 0o600, flag: 'wx' });
    const relationships = SqlitePortableArchiveRelationshipIndex.open({
      path: scratch,
      busyTimeoutMs: 1_000,
      fail: () => {
        throw new Error('ACTION_PORTABLE_RELATIONSHIP_REJECTED');
      },
    });
    try {
      await restorePortableArchiveToStaging({
        database: target,
        readModelPublication: baselineReadModelPublication,
        chunks: [readFileSync(destinationPath)],
        passphrase: 'synthetic portable passphrase',
        inventory: new MemoryPortableInventoryJournal(),
        relationships,
        restoredAtMs: Date.now(),
        targetRestoreEpoch: 1,
        installation: { installationId: randomUUID(), controlCenterPort: 31415, dataGenerationId: randomUUID(), activePairBindingId: randomUUID() },
      });
      expect(target.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 0 });
      expect(target.get('SELECT COUNT(*) AS count FROM dl_data_use_grants')).toEqual({ count: 0 });
      expect(target.get('SELECT COUNT(*) AS count FROM ac_execution_steps')).toEqual({ count: 0 });
      expect(target.get(contentSql, output.sourceRevisionId)).toEqual(originalContent);
      const repository = new SqliteSourceEvidenceRepository(target, new ReadModelStore(target));
      expect(repository.capabilityOutputAvailable(output.sourceId)).toBe(true);
      expect(repository.capabilityOutputInputRefs(output.sourceId)).toEqual(original.capabilityProvenance!.inputRefs);
      const reexported = [...new SqliteSourceEvidencePortableExportRepository(target).sources()].find((source) => source.sourceId === output.sourceId)!;
      expect(reexported.capabilityProvenance).toEqual(original.capabilityProvenance);
      expect(target.all('PRAGMA foreign_key_check')).toEqual([]);
      if (mode === 'COMPOSED') {
        await reexportRestored(target);
        await rejectsInvalidLineage(
          fixture.core,
          { sourceId: output.sourceId, sourceRevisionId: output.sourceRevisionId, evidenceSpanId: output.evidenceSpanId },
          original.capabilityProvenance!.inputRefs,
        );
      }
      expect(repository.markSourceDeletePending(problem.goalSourceId!, 1)).toBe(true);
      expect(repository.capabilityOutputAvailable(output.sourceId)).toBe(false);
    } finally {
      try {
        relationships.close();
      } finally {
        target.close();
      }
    }
  },
  30_000,
);
