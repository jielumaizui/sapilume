import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../composition/paths.js';
import { PortableArchiveExportCoordinator } from '../../composition/portable-archive-export.js';
import { freezePortableExportOrigins } from '../../composition/portable-export-origins.js';
import { createPortableOwnerCodecs } from '../../composition/portable-owner-records.js';
import { collectPortableOriginFacts } from '../../composition/portable-owner-registry.js';
import { restorePortableArchiveToStaging } from '../../composition/portable-staging-restore.js';
import { baselineReadModelPublication } from '../../composition/read-model-publication.js';
import type { RunningCore } from '../../composition/root.js';
import { JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX, JudgmentStandardPayloadV1Schema } from '../../modules/cognition/judgment-standard-contract.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { DurableWorkRunner } from '../../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../../support/durable-work/owner-work-registry.js';
import { ApplicationAdmissionGate } from '../../support/request-quiescence.js';
import { judgmentHttpPayload, startJudgmentHttpFixture } from '../../test-support/judgment-http-fixture.js';
import { MemoryPortableInventoryJournal } from '../../test-support/portable-archive-test-support.js';
import { SqliteCognitionPortableExportRepository } from './cognition-portable-export-repository.js';
import { SqliteCognitionPortableRestoreRepository } from './cognition-portable-restore-repository.js';
import { SqliteDataLifecyclePortableExportRepository } from './data-lifecycle-portable-export-repository.js';
import { openDatabase, type SqliteDatabase } from './database.js';
import { runMigrations } from './migrations.js';
import { SqlitePortableArchiveOperationRepository } from './portable-archive-operation-repository.js';
import { SqlitePortableArchiveRelationshipIndex } from './portable-archive-relationship-index.js';
import { SqliteSourceEvidencePortableExportRepository } from './source-evidence-portable-export-repository.js';
import { SqliteUserControlPortableExportRepository } from './user-control-portable-export-repository.js';

const roots: string[] = [];
const cores: RunningCore[] = [];
const databases: SqliteDatabase[] = [];
const coordinators: PortableArchiveExportCoordinator[] = [];
const passphrase = 'isolated portable ordering passphrase';
let prepared: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  prepared = await fixture();
});
afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) await coordinator.stop();
  for (const core of cores.splice(0)) await core.close();
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-standard-order-'));
  roots.push(root);
  return root;
}

function records(database: SqliteDatabase) {
  const sources = {
    cognition: new SqliteCognitionPortableExportRepository(database),
    userControl: new SqliteUserControlPortableExportRepository(database),
    dataLifecycle: new SqliteDataLifecyclePortableExportRepository(database),
    sourceEvidence: new SqliteSourceEvidencePortableExportRepository(database),
  };
  const codecs = createPortableOwnerCodecs();
  const origins = freezePortableExportOrigins({ originAliasKey: Buffer.alloc(32, 1), facts: collectPortableOriginFacts(codecs, sources) });
  return [...codecs.find((codec) => codec.ownerId === 'cognition')!.records(sources, origins)].filter(
    (record) => record.recordType === 'JUDGMENT_STANDARD_PROPOSAL',
  );
}

async function fixture() {
  const { core } = await startJudgmentHttpFixture(roots, cores);
  core.stack.p5Settings.configure({
    p5Enabled: true,
    judgmentStandardFormationEnabled: true,
    expectedP5Revision: 0,
    expectedJudgmentStandardFormationRevision: 0,
  });
  const { standard } = core.stack.judgmentStandards.create({
    commandId: randomUUID(),
    normativeText: 'I will check primary maintenance records and exit costs when selecting a production dependency.',
    payload: JudgmentStandardPayloadV1Schema.parse(judgmentHttpPayload),
    temporalValidity: { kind: 'STANDING' },
    materialApplicabilityCovered: true,
    expectedP5Revision: 1,
    expectedJudgmentStandardFormationRevision: 1,
    expectedRestoreEpoch: 0,
  });
  const path = core.stack.db.all<{ name: string; file: string }>('PRAGMA database_list').find((row) => row.name === 'main')!.file;
  await core.close();
  cores.splice(cores.indexOf(core), 1);
  const database = openDatabase(path, 1_000);
  databases.push(database);
  const base = records(database)[0]!.body;
  function restoreProposal(portableStandardId: string, version: 1 | 2 = 2) {
    new SqliteCognitionPortableRestoreRepository(database).writeRecord({
      ownerId: 'cognition',
      ownerOrdinal: 3,
      recordId: randomUUID(),
      recordType: 'JUDGMENT_STANDARD_PROPOSAL',
      ordinal: 0,
      primaryKeyScj1: Buffer.from(canonicalJsonScj1([portableStandardId])),
      contentRefs: [],
      body:
        version === 2
          ? { ...base, portableStandardId }
          : {
              portableStandardId,
              canonicalStatement: base.canonicalStatement,
              payload: base.payload,
              payloadDigest: base.payloadDigest,
              temporalValidity: base.temporalValidity,
              sourceRevisionId: standard.sourceRevisionId,
              evidenceSpanId: standard.evidenceSpanId,
              createdAtMs: base.createdAtMs,
            },
    });
  }
  return { database, standard, restoreProposal };
}

function exporter(database: SqliteDatabase) {
  const gate = new ApplicationAdmissionGate();
  const store = new SqlitePortableArchiveOperationRepository(database);
  const coordinator = new PortableArchiveExportCoordinator({
    liveDatabase: database,
    operationStore: store,
    admissionGate: gate,
    durableWorkRunner: new DurableWorkRunner({
      registry: new OwnerWorkRegistry(),
      admissionGate: gate,
      lanes: {
        CAPTURE: { claimLimit: 1, concurrency: 1 },
        MODEL: { claimLimit: 1, concurrency: 1 },
        MAINTENANCE: { claimLimit: 1, concurrency: 1 },
      },
      onUnexpectedFailure: () => undefined,
    }),
    dataDir: dirname(database.all<{ name: string; file: string }>('PRAGMA database_list').find((row) => row.name === 'main')!.file),
    sqliteBusyTimeoutMs: 1_000,
    nowMs: Date.now,
  });
  coordinators.push(coordinator);
  const root = temporaryRoot();
  const destinationPath = join(root, 'archive.sappa');
  const operationId = randomUUID();
  return { coordinator, store, operationId, destinationPath, stagingPath: join(root, `.sapilume-${operationId}.sappa-staging`) };
}

async function exportArchive(database: SqliteDatabase) {
  const subject = exporter(database);
  const nowMs = Date.now();
  await subject.coordinator.createPreview({ operationId: subject.operationId, nowMs, expiresAtMs: nowMs + 60_000 });
  await subject.coordinator.export({ operationId: subject.operationId, destinationPath: subject.destinationPath, passphrase, nowMs: Date.now() });
  expect(subject.store.find(subject.operationId)).toMatchObject({ state: 'COMPLETED', cleanupState: 'RELEASED' });
  expect(existsSync(subject.stagingPath)).toBe(false);
  await subject.coordinator.stop();
  return subject.destinationPath;
}

async function restoreArchive(path: string) {
  const root = temporaryRoot();
  const database = openDatabase(join(root, 'sapilume.db'), 1_000);
  databases.push(database);
  expect(runMigrations(database, defaultMigrationsDir)).toHaveLength(74);
  const scratch = join(root, 'relationships.sqlite');
  writeFileSync(scratch, '', { mode: 0o600, flag: 'wx' });
  const relationships = SqlitePortableArchiveRelationshipIndex.open({
    path: scratch,
    busyTimeoutMs: 1_000,
    fail() {
      throw new Error('PORTABLE_ORDER_RELATIONSHIP_REJECTED');
    },
  });
  try {
    const receipt = await restorePortableArchiveToStaging({
      database,
      readModelPublication: baselineReadModelPublication,
      chunks: [readFileSync(path)],
      passphrase,
      inventory: new MemoryPortableInventoryJournal(),
      relationships,
      restoredAtMs: Date.now(),
      targetRestoreEpoch: 0,
      installation: {
        installationId: randomUUID(),
        controlCenterPort: 43119,
        dataGenerationId: randomUUID(),
        activePairBindingId: randomUUID(),
      },
    });
    expect(receipt.checks.portableRoundTripCheck).toBe('PASSED');
  } finally {
    relationships.close();
  }
  expect(database.get('SELECT COUNT(*) AS count FROM cg_cognitions')).toEqual({ count: 0 });
  expect(database.get('SELECT COUNT(*) AS count FROM cg_judgment_standard_payloads')).toEqual({ count: 0 });
  expect(database.get('SELECT COUNT(*) AS count FROM dl_data_use_grants')).toEqual({ count: 0 });
  expect(database.all('SELECT DISTINCT disposition, cognition_id FROM cg_proposals')).toEqual([{ disposition: 'DEFERRED', cognition_id: null }]);
  return database;
}

it('orders final portable IDs before encoding mixed native and restored proposals', async () => {
  const { database, standard, restoreProposal } = prepared;
  expect(records(database).map((record) => record.body.portableStandardId)).toEqual([standard.cognitionId]);
  const restored = [
    '00000000-0000-4000-8000-000000000001',
    `${standard.cognitionId}!`,
    'zzz',
    'a"',
    'a\\',
    'a\n',
    'a\t',
    'a😀',
    'a𐀀',
    `${JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX}nested`,
    'P5-portable-judgment-standard:case-sensitive',
    'raw-proposal',
  ];
  restored.forEach((id, index) => restoreProposal(id, index % 2 === 0 ? 1 : 2));
  database.run(
    'UPDATE cg_proposals SET proposal_identity = ? WHERE proposal_identity = ?',
    'raw-proposal',
    `${JUDGMENT_STANDARD_PORTABLE_PROPOSAL_PREFIX}raw-proposal`,
  );
  const expected = [...restored, standard.cognitionId].sort((a, b) => Buffer.compare(Buffer.from(canonicalJsonScj1([a])), Buffer.from(canonicalJsonScj1([b]))));
  expect([...new SqliteCognitionPortableExportRepository(database).judgmentStandardProposals()].map((row) => row.portableStandardId)).toEqual(expected);
  expect(records(database).map((record) => JSON.parse(record.primaryKeyScj1.toString('utf8')))).toEqual(expected.map((id) => [id]));
});

it('rejects a canonical native/restored ID collision without publishing or retaining staging', async () => {
  const { database, standard, restoreProposal } = prepared;
  restoreProposal(standard.cognitionId);
  expect([...new SqliteCognitionPortableExportRepository(database).judgmentStandardProposals()]).toHaveLength(2);
  expect(() => records(database)).toThrow();
  const subject = exporter(database);
  const nowMs = Date.now();
  await expect(subject.coordinator.createPreview({ operationId: subject.operationId, nowMs, expiresAtMs: nowMs + 60_000 })).rejects.toThrow();
  expect(subject.store.find(subject.operationId)).toMatchObject({ state: 'FAILED', cleanupState: 'RELEASED' });
  expect(existsSync(subject.destinationPath)).toBe(false);
  expect(existsSync(subject.stagingPath)).toBe(false);
});

it('exports a native-only standard through the actual encrypted coordinator', async () => {
  const { database } = prepared;
  await exportArchive(database);
});

it('preserves low and interleaved v1/v2 proposals through encrypted restore and re-export', async () => {
  const { database, standard, restoreProposal } = prepared;
  restoreProposal('00000000-0000-4000-8000-000000000001', 1);
  restoreProposal(`${standard.cognitionId}!`, 2);
  restoreProposal(`sha256:${'f'.repeat(64)}`, 2);
  const firstArchive = await exportArchive(database);
  const expected = records(database).map((record) => record.body);
  expect(expected).toHaveLength(4);
  const restored = await restoreArchive(firstArchive);
  expect(records(restored).map((record) => record.body)).toEqual(expected);
  const secondArchive = await exportArchive(restored);
  const restoredAgain = await restoreArchive(secondArchive);
  expect(records(restoredAgain).map((record) => record.body)).toEqual(expected);
  expect(restoredAgain.get('SELECT COUNT(*) AS count FROM ac_executions')).toEqual({ count: 0 });
});
