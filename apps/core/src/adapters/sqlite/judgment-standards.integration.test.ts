import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { PortableArchiveExportCoordinator } from '../../composition/portable-archive-export.js';
import { freezePortableExportOrigins } from '../../composition/portable-export-origins.js';
import { createPortableOwnerCodecs, type PortableOwnerRestoreRecord } from '../../composition/portable-owner-records.js';
import { collectPortableOriginFacts } from '../../composition/portable-owner-registry.js';
import { restorePortableArchiveToStaging } from '../../composition/portable-staging-restore.js';
import { baselineReadModelPublication } from '../../composition/read-model-publication.js';
import { type RunningCore, startCore } from '../../composition/root.js';
import { CognitionStateCorrupt } from '../../modules/cognition/cognition-contract.js';
import type { CognitionDependencies } from '../../modules/cognition/cognition-dependencies.js';
import type { CognitionOrchestrationOwnerPort } from '../../modules/cognition/cognition-orchestration-internals.js';
import { CognitionRelationPolicy } from '../../modules/cognition/cognition-relation-policy.js';
import { CognitionSourceProvenancePolicy } from '../../modules/cognition/cognition-source-provenance-policy.js';
import { JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX, type JudgmentStandardPayloadV1 } from '../../modules/cognition/judgment-standard-contract.js';
import { judgmentStandardPayloadDigest } from '../../modules/cognition/judgment-standard-digest.js';
import {
  JudgmentStandardAdmissionStale,
  JudgmentStandardConflict,
  JudgmentStandardDisabled,
  JudgmentStandardStaleBaseRevision,
} from '../../modules/cognition/judgment-standards.js';
import { FakePlatformAdapter } from '../../platform/platform-adapter.js';
import { DurableWorkRunner } from '../../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../../support/durable-work/owner-work-registry.js';
import { ReadModelStore } from '../../support/read-models/read-model-store.js';
import { ApplicationAdmissionGate } from '../../support/request-quiescence.js';
import { freePort } from '../../test-support/core-start-fixture.js';
import { ISOLATED_AGENT_PROBES } from '../../test-support/isolated-agent-probes.mjs';
import { MemoryPortableInventoryJournal, MemoryPortableRelationshipIndex } from '../../test-support/portable-archive-test-support.js';
import { SqliteCognitionPortableExportRepository } from './cognition-portable-export-repository.js';
import { SqliteCognitionPortableRestoreRepository } from './cognition-portable-restore-repository.js';
import { SqliteCognitionRepository } from './cognition-repository.js';
import { SqliteDataLifecyclePortableExportRepository } from './data-lifecycle-portable-export-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { SqliteJudgmentStandardStore } from './judgment-standard-store.js';
import { runMigrations } from './migrations.js';
import { SqlitePortableArchiveOperationRepository } from './portable-archive-operation-repository.js';
import { SqliteSourceEvidencePortableExportRepository } from './source-evidence-portable-export-repository.js';
import { SqliteUserControlPortableExportRepository } from './user-control-portable-export-repository.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
const coordinators: PortableArchiveExportCoordinator[] = [];
const databases: SqliteDatabase[] = [];
const dataDirectories = new Map<RunningCore, string>();

afterEach(async () => {
  vi.restoreAllMocks();
  while (coordinators.length > 0) await coordinators.pop()!.stop();
  while (cores.length > 0) await cores.pop()!.close();
  while (databases.length > 0) databases.pop()!.close();
  dataDirectories.clear();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const payload: JudgmentStandardPayloadV1 = {
  trigger: {
    decisionDomain: 'dependency choices',
    situationSummary: 'Choose a production dependency',
    requiredCues: ['maintenance history', 'exit cost'],
    excludedCues: ['popularity alone'],
  },
  judgmentMoves: [{ kind: 'CHECK', prompt: 'Check maintenance history', materiality: 'REQUIRED' }],
  evidenceRequirements: [
    {
      role: 'SUPPORT',
      description: 'Use primary maintenance records',
      acceptableSourceKindIds: ['FILE', 'USER_COMMAND'],
      minIndependentGroups: 1,
      requiresObjectiveObservation: false,
    },
  ],
  applicability: {
    summary: 'Production dependency choices',
    activities: ['software design'],
    objects: ['dependencies'],
    toolsTechnologies: [],
    environments: ['production'],
    audiences: [],
  },
  recommendedObservation: 'Review the latest two release cycles',
};

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-judgment-standard-'));
  roots.push(root);
  const dataDir = join(root, 'data');
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<title>Sapilume</title>');
  const core = await startCore({
    dataDir,
    uiDir,
    platform: new FakePlatformAdapter(dataDir),
    port: await freePort(),
    autoOpen: false,
    ...ISOLATED_AGENT_PROBES,
  });
  cores.push(core);
  dataDirectories.set(core, dataDir);
  return core;
}

function exportRunner(admissionGate: ApplicationAdmissionGate): DurableWorkRunner {
  return new DurableWorkRunner({
    registry: new OwnerWorkRegistry(),
    admissionGate,
    lanes: {
      CAPTURE: { claimLimit: 1, concurrency: 1 },
      MODEL: { claimLimit: 1, concurrency: 1 },
      MAINTENANCE: { claimLimit: 1, concurrency: 1 },
    },
    onUnexpectedFailure: () => undefined,
  });
}

function createCommand(commandId: string = randomUUID()) {
  return {
    commandId,
    normativeText: 'I will always check maintenance history and exit cost when choosing a production dependency.',
    payload,
    temporalValidity: { kind: 'STANDING' } as const,
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  };
}

describe('JudgmentStandard direct vertical slice', () => {
  it('keeps disabled admission source- and cognition-free', async () => {
    const core = await fixture();
    expect(() => core.stack.judgmentStandards.create({ ...createCommand(), expectedP5Revision: 0, expectedJudgmentStandardFormationRevision: 0 })).toThrow(
      JudgmentStandardDisabled,
    );
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'JUDGMENT_STANDARD_COMMAND_V1'`)).toEqual({ count: 0 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: 0 });
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind = 'USER_COMMAND_CAPTURE'`)).toEqual({ count: 0 });
  });

  it('atomically creates, reads, replays and corrects one structured UserDecision', async () => {
    const core = await fixture();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    const command = createCommand();
    const created = core.stack.judgmentStandards.create(command);
    expect(created.created).toBe(true);
    expect(created.standard).toMatchObject({
      semanticForm: 'JUDGMENT_STANDARD_V1',
      revisionNo: 1,
      normativeText: command.normativeText,
      projection: { eligibility: 'ELIGIBLE', baseMaturity: 'ESTABLISHED', reason: 'DIRECT_USER_NORM' },
      gaps: [{ target: { kind: 'STANDARD_REQUIREMENT', requirementOrdinal: 0 }, state: 'OPEN', generation: 1 }],
    });
    expect(core.stack.judgmentStandards.create(command)).toEqual({ ...created, created: false });
    expect(() => core.stack.judgmentStandards.create({ ...command, materialApplicabilityCovered: false })).toThrow(JudgmentStandardConflict);
    expect(core.stack.judgmentStandards.read(created.standard.cognitionId)).toEqual(created.standard);
    const repository = new SqliteCognitionRepository(core.stack.db, new ReadModelStore(core.stack.db));
    const owner = {
      readLexicalProjection: () => {
        throw new Error('structured standards must not enter the generic relation model window');
      },
    } as unknown as CognitionOrchestrationOwnerPort;
    const dependencies = {
      repository,
      sourceEvidence: core.stack.sourceEvidence,
      relationCandidates: {
        relationCandidates: () => [{ revisionId: created.standard.revisionId, cognitionId: created.standard.cognitionId }],
      },
    } as unknown as CognitionDependencies;
    const relations = new CognitionRelationPolicy(dependencies, owner, new CognitionSourceProvenancePolicy(dependencies));
    const createOperation = repository.getOperation(
      core.stack.db.get<{ created_by_operation_id: string }>(
        'SELECT created_by_operation_id FROM cg_revisions WHERE cognitive_revision_id = ?',
        created.standard.revisionId,
      )!.created_by_operation_id,
    )!;
    const exactBasis = core.stack.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'USER_INSPECTION',
      evidenceSpanIds: [created.standard.evidenceSpanId],
    });
    expect(relations.recallRequestCandidates(createOperation, exactBasis)).toEqual([]);
    expect(
      relations.verifiedCandidateHead(created.standard.revisionId, 'UserDecision', created.standard.payload.applicability, created.standard.temporalValidity),
    ).toBeNull();

    const correction = core.stack.judgmentStandards.correct({
      ...createCommand(randomUUID()),
      cognitionId: created.standard.cognitionId,
      expectedRevisionId: created.standard.revisionId,
      relation: 'NARROWS',
      normativeText: 'For production services, I will check maintenance history before choosing a dependency.',
      payload: {
        ...payload,
        applicability: { ...payload.applicability, summary: 'Production service dependency choices' },
      },
    });
    expect(correction.standard).toMatchObject({ cognitionId: created.standard.cognitionId, revisionNo: 2 });
    expect(core.stack.db.get('SELECT relation_type FROM cg_relations WHERE from_revision_id = ?', correction.standard.revisionId)).toEqual({
      relation_type: 'NARROWS',
    });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: 2 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_evidence_gaps')).toEqual({ count: 2 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_revisions WHERE cognition_id = ?', created.standard.cognitionId)).toEqual({ count: 2 });
    expect(
      core.stack.db.all(
        `SELECT owner_object_id, supersedes_revision_id
         FROM app_cognition_fts_work_receipts
         WHERE owner_object_id IN (?, ?)
         ORDER BY owner_watermark`,
        created.standard.revisionId,
        correction.standard.revisionId,
      ),
    ).toEqual([
      { owner_object_id: created.standard.revisionId, supersedes_revision_id: null },
      { owner_object_id: correction.standard.revisionId, supersedes_revision_id: created.standard.revisionId },
    ]);

    expect(() =>
      core.stack.judgmentStandards.correct({
        ...createCommand(randomUUID()),
        cognitionId: created.standard.cognitionId,
        expectedRevisionId: created.standard.revisionId,
        relation: 'SUPERSEDES',
      }),
    ).toThrow(JudgmentStandardStaleBaseRevision);
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: 2 });
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM cg_operations WHERE state <> 'completed'`)).toEqual({ count: 0 });
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('reuses Cognition FORGET while keeping the retracted revision and structured payload atomic', async () => {
    const core = await fixture();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    const command = createCommand();
    const created = core.stack.judgmentStandards.create(command);
    const receipt = core.stack.cognition.submit({
      kind: 'FORGET',
      channel: 'BROWSER',
      commandText: 'Stop using this judgment standard.',
      callerIdempotencyKey: randomUUID(),
      agentRegistrationId: null,
      targetHint: { kind: 'COGNITION_ID', cognitionId: created.standard.cognitionId },
      useForEvolution: false,
    });

    expect(await core.stack.cognition.driveInteractive(receipt.operationId, Date.now() + 2_000)).toMatchObject({
      finalResult: 'SAVED',
      finalDetailCode: 'COGNITION_WITHDRAWN',
    });
    expect(core.stack.judgmentStandards.read(created.standard.cognitionId)).toBeNull();
    expect(core.stack.judgmentStandards.create(command)).toMatchObject({
      created: false,
      standard: {
        cognitionId: created.standard.cognitionId,
        revisionId: created.standard.revisionId,
        projection: { eligibility: 'INELIGIBLE', baseMaturity: 'TENTATIVE', reason: 'NOT_CURRENT_REVISION' },
      },
    });
    expect(
      core.stack.db.get(
        `SELECT cognition.lifecycle_state AS cognition_lifecycle,
                revision.lifecycle_state AS revision_lifecycle,
                payload.command_id, payload.canonical_digest,
                payload.norm_source_revision_id, payload.norm_evidence_span_id
         FROM cg_cognitions AS cognition
         JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
         JOIN cg_judgment_standard_payloads AS payload ON payload.cognitive_revision_id = revision.cognitive_revision_id
         WHERE cognition.cognition_id = ?`,
        created.standard.cognitionId,
      ),
    ).toEqual({
      cognition_lifecycle: 'WITHDRAWN',
      revision_lifecycle: 'RETRACTED',
      command_id: null,
      canonical_digest: created.standard.payloadDigest,
      norm_source_revision_id: created.standard.sourceRevisionId,
      norm_evidence_span_id: created.standard.evidenceSpanId,
    });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: 2 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_revisions WHERE cognition_id = ?', created.standard.cognitionId)).toEqual({ count: 2 });
    expect([...new SqliteCognitionPortableExportRepository(core.stack.db).judgmentStandardProposals()]).toEqual([]);
    expect(core.stack.db.all('PRAGMA foreign_key_check')).toEqual([]);
  });

  it('rolls back Source and Cognition when the capture grant is revoked before the owner transaction', async () => {
    const core = await fixture();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    const originalGrantUse = core.stack.dataLifecycle.grantUse.bind(core.stack.dataLifecycle);
    vi.spyOn(core.stack.dataLifecycle, 'grantUse').mockImplementation((command) => {
      const grant = originalGrantUse(command);
      core.stack.dataLifecycle.revokeGrant(grant.permissionId);
      return grant;
    });

    expect(() => core.stack.judgmentStandards.create(createCommand())).toThrow(JudgmentStandardAdmissionStale);
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'JUDGMENT_STANDARD_COMMAND_V1'`)).toEqual({ count: 0 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: 0 });
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM cg_triggers WHERE processor_version = 'p5-judgment-standard-direct-v1'`)).toEqual({ count: 0 });
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind = 'USER_COMMAND_CAPTURE'`)).toEqual({ count: 0 });
  });

  it('refuses an external-role basis before direct standard admission and rolls the whole command back', async () => {
    const core = await fixture();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    const capture = core.stack.sourceEvidence.runFeedback.record.bind(core.stack.sourceEvidence.runFeedback);
    vi.spyOn(core.stack.sourceEvidence.runFeedback, 'record').mockImplementation((command) => {
      const saved = capture(command);
      core.stack.db.run(
        `UPDATE se_evidence SET role = 'DOCUMENT'
         WHERE evidence_id = (SELECT evidence_id FROM se_evidence_spans WHERE evidence_span_id = ?)`,
        saved.record.evidenceSpanId,
      );
      return saved;
    });

    expect(() => core.stack.judgmentStandards.create(createCommand())).toThrow(JudgmentStandardAdmissionStale);
    expect(core.stack.db.get('SELECT count(*) AS count FROM cg_cognitions')).toEqual({ count: 0 });
    expect(core.stack.db.get("SELECT count(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'JUDGMENT_STANDARD_COMMAND_V1'")).toEqual({ count: 0 });
  });

  it('rejects stale settings, restore, permission, and deletion generations before Source capture', async () => {
    const core = await fixture();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });

    expect(() => core.stack.judgmentStandards.create({ ...createCommand(), expectedP5Revision: 0 })).toThrow(JudgmentStandardAdmissionStale);
    expect(() => core.stack.judgmentStandards.create({ ...createCommand(), expectedRestoreEpoch: 1 })).toThrow(JudgmentStandardAdmissionStale);

    const checkEligibility = core.stack.dataLifecycle.checkEligibility.bind(core.stack.dataLifecycle);
    const generationDrift = vi.spyOn(core.stack.dataLifecycle, 'checkEligibility').mockImplementation((request) => {
      const eligibility = checkEligibility(request);
      return { ...eligibility, generation: eligibility.generation + 1 };
    });
    expect(() => core.stack.judgmentStandards.create(createCommand())).toThrow(JudgmentStandardAdmissionStale);
    generationDrift.mockRestore();

    const deleteRace = vi.spyOn(core.stack.dataLifecycle, 'deletionBarrierFor').mockReturnValue({ generation: 1, sourceGeneration: 1 });
    expect(() => core.stack.judgmentStandards.create(createCommand())).toThrow(JudgmentStandardAdmissionStale);
    deleteRace.mockRestore();

    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'JUDGMENT_STANDARD_COMMAND_V1'`)).toEqual({ count: 0 });
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM se_sources WHERE source_kind = 'USER_COMMAND'`)).toEqual({ count: 0 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_cognitions')).toEqual({ count: 0 });
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM cg_triggers WHERE processor_version = 'p5-judgment-standard-direct-v1'`)).toEqual({ count: 0 });
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind = 'USER_COMMAND_CAPTURE'`)).toEqual({ count: 0 });
  });

  it('rolls the exact Source, revision, operation and Cognition back when the payload companion write fails', async () => {
    const core = await fixture();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    const payloadWrite = vi.spyOn(SqliteJudgmentStandardStore.prototype, 'insertPayload').mockImplementation(() => {
      throw new Error('synthetic payload write failure');
    });

    expect(() => core.stack.judgmentStandards.create(createCommand())).toThrow('synthetic payload write failure');
    payloadWrite.mockRestore();

    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM se_user_command_receipts WHERE typed_kind = 'JUDGMENT_STANDARD_COMMAND_V1'`)).toEqual({ count: 0 });
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM se_sources WHERE source_kind = 'USER_COMMAND'`)).toEqual({ count: 0 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_cognitions')).toEqual({ count: 0 });
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: 0 });
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM cg_triggers WHERE processor_version = 'p5-judgment-standard-direct-v1'`)).toEqual({ count: 0 });
    expect(core.stack.db.get(`SELECT COUNT(*) AS count FROM dl_data_use_grants WHERE use_kind = 'USER_COMMAND_CAPTURE'`)).toEqual({ count: 0 });
  });

  it('fails closed instead of treating a standard with a missing companion as a generic UserDecision', async () => {
    const core = await fixture();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    const created = core.stack.judgmentStandards.create(createCommand());
    core.stack.db.run('DELETE FROM cg_judgment_standard_payloads WHERE cognitive_revision_id = ?', created.standard.revisionId);

    expect(() => core.stack.judgmentStandards.read(created.standard.cognitionId)).toThrow(CognitionStateCorrupt);
    const repository = new SqliteCognitionRepository(core.stack.db, new ReadModelStore(core.stack.db));
    expect(() => repository.hasJudgmentStandardPayload(created.standard.revisionId)).toThrow(CognitionStateCorrupt);
    expect(() => [...new SqliteCognitionPortableExportRepository(core.stack.db).originFacts()]).toThrow(CognitionStateCorrupt);
  });

  it('exports the current structure and exact refs without exporting a trusted current Cognition', async () => {
    const core = await fixture();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    const created = core.stack.judgmentStandards.create(createCommand('portable-export-command'));
    const sources = {
      userControl: new SqliteUserControlPortableExportRepository(core.stack.db),
      dataLifecycle: new SqliteDataLifecyclePortableExportRepository(core.stack.db),
      sourceEvidence: new SqliteSourceEvidencePortableExportRepository(core.stack.db),
      cognition: new SqliteCognitionPortableExportRepository(core.stack.db),
    };
    const codecs = createPortableOwnerCodecs();
    const origins = freezePortableExportOrigins({
      originAliasKey: Buffer.alloc(32, 1),
      facts: collectPortableOriginFacts(codecs, sources),
    });
    const records = [...codecs[3]!.records(sources, origins)];
    expect(records.map((record) => record.recordType)).toEqual(['JUDGMENT_STANDARD_PROPOSAL']);
    expect(records[0]?.body).toMatchObject({
      portableStandardId: created.standard.cognitionId,
      canonicalStatement: created.standard.normativeText,
      payload,
      payloadDigest: created.standard.payloadDigest,
      recordVersion: 2,
      basisRefs: [{ sourceRevisionId: created.standard.sourceRevisionId, evidenceSpanId: created.standard.evidenceSpanId }],
      authorEvidenceSpanId: created.standard.evidenceSpanId,
      applicabilityEvidenceSpanIds: [created.standard.evidenceSpanId],
    });
    expect(records[0]?.body).not.toHaveProperty('projection');
    expect(records[0]?.body).not.toHaveProperty('maturity');
    expect(records[0]?.body).not.toHaveProperty('trust');
  });

  it('restores a portable standard only as a deferred proposal with its exact refs', async () => {
    const core = await fixture();
    const portableStandardId = `sha256:${'a'.repeat(64)}`;
    const sourceId = core.stack.sourceEvidence.runFeedback.allocateSourceId();
    const userId = core.stack.db.get<{ user_id: string }>('SELECT user_id FROM uc_users')!.user_id;
    const source = core.stack.sourceEvidence.runFeedback.record({
      sourceId,
      userId,
      commandId: 'portable-import-source',
      judgmentStandardCommandId: 'portable-import-source',
      text: 'I will check primary records before choosing a dependency.',
      permissionGeneration: 1,
      fingerprint: 'portable-import-fingerprint',
    }).record;
    const record: PortableOwnerRestoreRecord = {
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordId: 'portable-record-id',
      recordType: 'JUDGMENT_STANDARD_PROPOSAL',
      ordinal: 0,
      primaryKeyScj1: Buffer.from(JSON.stringify([portableStandardId])),
      contentRefs: [],
      body: {
        portableStandardId,
        canonicalStatement: 'I will check primary records before choosing a dependency.',
        payload,
        payloadDigest: judgmentStandardPayloadDigest(payload),
        temporalValidity: { kind: 'STANDING' },
        sourceRevisionId: source.sourceRevisionId,
        evidenceSpanId: source.evidenceSpanId,
        createdAtMs: 10,
      },
    };
    new SqliteCognitionPortableRestoreRepository(core.stack.db).writeRecord(record);
    expect(core.stack.db.get('SELECT COUNT(*) AS count FROM cg_cognitions')).toEqual({ count: 0 });
    expect(core.stack.db.get('SELECT disposition, cognition_id, proposal_identity FROM cg_proposals')).toEqual({
      disposition: 'DEFERRED',
      cognition_id: null,
      proposal_identity: `${JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX}${portableStandardId}`,
    });
    expect(core.stack.db.get('SELECT semantic_form, canonical_digest FROM cg_judgment_standard_proposal_payloads')).toEqual({
      semantic_form: 'JUDGMENT_STANDARD_V1',
      canonical_digest: judgmentStandardPayloadDigest(payload),
    });
    expect(core.stack.db.get('SELECT source_revision_id, target_span_refs_json FROM cg_triggers')).toEqual({
      source_revision_id: source.sourceRevisionId,
      target_span_refs_json: JSON.stringify([{ sourceRevisionId: source.sourceRevisionId, evidenceSpanId: source.evidenceSpanId, sourceId }]),
    });
    expect([...new SqliteCognitionPortableExportRepository(core.stack.db).judgmentStandardProposals()]).toMatchObject([{ portableStandardId }]);
    core.stack.db.run(`UPDATE se_sources SET lifecycle_state = 'CONTENT_REMOVED' WHERE source_id = ?`, sourceId);
    expect([...new SqliteCognitionPortableExportRepository(core.stack.db).judgmentStandardProposals()]).toEqual([]);
  });

  it('fails closed when a restored portable proposal loses its typed companion', async () => {
    const core = await fixture();
    const portableStandardId = `sha256:${'b'.repeat(64)}`;
    const sourceId = core.stack.sourceEvidence.runFeedback.allocateSourceId();
    const userId = core.stack.db.get<{ user_id: string }>('SELECT user_id FROM uc_users')!.user_id;
    const source = core.stack.sourceEvidence.runFeedback.record({
      sourceId,
      userId,
      commandId: 'portable-corrupt-source',
      judgmentStandardCommandId: 'portable-corrupt-source',
      text: 'I will compare independent evidence before changing a long-term rule.',
      permissionGeneration: 1,
      fingerprint: 'portable-corrupt-fingerprint',
    }).record;
    const record: PortableOwnerRestoreRecord = {
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordId: 'portable-corrupt-record-id',
      recordType: 'JUDGMENT_STANDARD_PROPOSAL',
      ordinal: 0,
      primaryKeyScj1: Buffer.from(JSON.stringify([portableStandardId])),
      contentRefs: [],
      body: {
        portableStandardId,
        canonicalStatement: 'I will compare independent evidence before changing a long-term rule.',
        payload,
        payloadDigest: judgmentStandardPayloadDigest(payload),
        temporalValidity: { kind: 'STANDING' },
        sourceRevisionId: source.sourceRevisionId,
        evidenceSpanId: source.evidenceSpanId,
        createdAtMs: 10,
      },
    };
    new SqliteCognitionPortableRestoreRepository(core.stack.db).writeRecord(record);
    core.stack.db.run('DELETE FROM cg_judgment_standard_proposal_payloads');

    expect(() => [...new SqliteCognitionPortableExportRepository(core.stack.db).judgmentStandardProposals()]).toThrow(CognitionStateCorrupt);
  });

  it('keeps the full encrypted export and staging restore chain proposal-only', async () => {
    const core = await fixture();
    core.stack.p5Settings.configure({
      p5Enabled: true,
      judgmentStandardFormationEnabled: true,
      expectedP5Revision: 0,
      expectedJudgmentStandardFormationRevision: 0,
    });
    const created = core.stack.judgmentStandards.create(createCommand('portable-roundtrip-command'));
    const userId = core.stack.db.get<{ user_id: string }>('SELECT user_id FROM uc_users')!.user_id;
    const multiSourceStatement = 'I will compare independent evidence before choosing a production dependency.';
    const multiSourceRefs = ['first', 'second', 'third'].map((suffix, index) => {
      const sourceId = core.stack.sourceEvidence.runFeedback.allocateSourceId();
      const record = core.stack.sourceEvidence.runFeedback.record({
        sourceId,
        userId,
        commandId: `portable-multi-${suffix}`,
        judgmentStandardCommandId: `portable-multi-${suffix}`,
        text: index === 0 ? multiSourceStatement : `${multiSourceStatement} Repeated in the ${suffix} episode.`,
        permissionGeneration: 1,
        fingerprint: `portable-multi-${suffix}-fingerprint`,
      }).record;
      return { sourceId, sourceRevisionId: record.sourceRevisionId, evidenceSpanId: record.evidenceSpanId };
    });
    const multiSourcePortableId = `sha256:${'c'.repeat(64)}`;
    new SqliteCognitionPortableRestoreRepository(core.stack.db).writeRecord({
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordId: 'portable-multi-source-record-id',
      recordType: 'JUDGMENT_STANDARD_PROPOSAL',
      ordinal: 0,
      primaryKeyScj1: Buffer.from(JSON.stringify([multiSourcePortableId])),
      contentRefs: [],
      body: {
        recordVersion: 2,
        portableStandardId: multiSourcePortableId,
        canonicalStatement: multiSourceStatement,
        payload,
        payloadDigest: judgmentStandardPayloadDigest(payload),
        temporalValidity: { kind: 'STANDING' },
        basisRefs: multiSourceRefs.map(({ sourceRevisionId, evidenceSpanId }) => ({ sourceRevisionId, evidenceSpanId })),
        authorEvidenceSpanId: multiSourceRefs[0]!.evidenceSpanId,
        applicabilityEvidenceSpanIds: [multiSourceRefs[0]!.evidenceSpanId],
        createdAtMs: 10,
      },
    });
    const databasePath = core.stack.db.all<{ name: string; file: string }>('PRAGMA database_list').find((row) => row.name === 'main')!.file;
    await core.close();
    cores.splice(cores.indexOf(core), 1);
    dataDirectories.delete(core);
    const sourceDatabase = openDatabase(databasePath, 1_000);
    databases.push(sourceDatabase);
    const admissionGate = new ApplicationAdmissionGate();
    const coordinator = new PortableArchiveExportCoordinator({
      liveDatabase: sourceDatabase,
      operationStore: new SqlitePortableArchiveOperationRepository(sourceDatabase),
      admissionGate,
      durableWorkRunner: exportRunner(admissionGate),
      dataDir: dirname(databasePath),
      sqliteBusyTimeoutMs: 1_000,
      nowMs: () => 20,
    });
    coordinators.push(coordinator);
    const preview = await coordinator.createPreview({
      operationId: 'a3a1d381-0385-42fb-80ca-b0503474bd40',
      userId,
      nowMs: 20,
      expiresAtMs: 120,
    });
    const archiveRoot = mkdtempSync(join(tmpdir(), 'sapilume-judgment-archive-'));
    roots.push(archiveRoot);
    const archivePath = join(archiveRoot, 'judgment-standard.sappa');
    await coordinator.export({
      operationId: preview.operationId,
      passphrase: 'judgment standard portable passphrase',
      destinationPath: archivePath,
      nowMs: 21,
    });
    const targetRoot = mkdtempSync(join(tmpdir(), 'sapilume-judgment-restore-'));
    roots.push(targetRoot);
    const target = openDatabase(join(targetRoot, 'sapilume.db'), 1_000);
    databases.push(target);
    expect(runMigrations(target, defaultMigrationsDir)).toHaveLength(50);
    const receipt = await restorePortableArchiveToStaging({
      database: target,
      readModelPublication: baselineReadModelPublication,
      chunks: [readFileSync(archivePath)],
      passphrase: 'judgment standard portable passphrase',
      inventory: new MemoryPortableInventoryJournal(),
      relationships: new MemoryPortableRelationshipIndex(),
      restoredAtMs: 22,
      targetRestoreEpoch: 0,
      installation: {
        installationId: 'judgment-standard-installation',
        controlCenterPort: 43119,
        dataGenerationId: 'judgment-standard-generation',
        activePairBindingId: 'judgment-standard-binding',
      },
    });
    expect(receipt.checks.portableRoundTripCheck).toBe('PASSED');
    expect(target.get('SELECT COUNT(*) AS count FROM cg_cognitions')).toEqual({ count: 0 });
    expect(target.get('SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: 0 });
    expect(
      target.get('SELECT disposition, cognition_id, canonical_statement FROM cg_proposals WHERE canonical_statement = ?', created.standard.normativeText),
    ).toEqual({
      disposition: 'DEFERRED',
      cognition_id: null,
      canonical_statement: created.standard.normativeText,
    });
    expect(
      target.get(
        `SELECT payload.payload_json, payload.canonical_digest
         FROM cg_judgment_standard_proposal_payloads AS payload
         JOIN cg_proposals AS proposal ON proposal.proposal_id = payload.proposal_id
         WHERE proposal.canonical_statement = ?`,
        created.standard.normativeText,
      ),
    ).toEqual({
      payload_json: JSON.stringify(payload),
      canonical_digest: created.standard.payloadDigest,
    });
    expect(
      target.get(
        `SELECT payload.author_evidence_span_id, payload.applicability_evidence_span_refs_json,
                payload.decision_episode_count, payload.provenance_group_count
         FROM cg_judgment_standard_proposal_payloads AS payload
         JOIN cg_proposals AS proposal ON proposal.proposal_id = payload.proposal_id
         WHERE proposal.proposal_identity = ?`,
        `${JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX}${multiSourcePortableId}`,
      ),
    ).toEqual({
      author_evidence_span_id: multiSourceRefs[0]!.evidenceSpanId,
      applicability_evidence_span_refs_json: JSON.stringify([multiSourceRefs[0]!.evidenceSpanId]),
      decision_episode_count: 0,
      provenance_group_count: 0,
    });
    expect(
      JSON.parse(
        target.get<{ target_span_refs_json: string }>(
          `SELECT trigger.target_span_refs_json
           FROM cg_triggers AS trigger
           JOIN cg_operations AS operation ON operation.trigger_id = trigger.trigger_id
           JOIN cg_proposals AS proposal ON proposal.operation_id = operation.operation_id
           WHERE proposal.proposal_identity = ?`,
          `${JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX}${multiSourcePortableId}`,
        )!.target_span_refs_json,
      ),
    ).toEqual(multiSourceRefs);
  });
});
