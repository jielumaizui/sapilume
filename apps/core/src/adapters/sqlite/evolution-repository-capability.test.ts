import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CapabilityGap } from '../../modules/evolution/capability-gap.js';
import { generateChangeAnalysisCases } from '../../modules/evolution/change-analysis-cases.js';
import { EvolutionConfiguration } from '../../modules/evolution/evolution-configuration.js';
import { capabilityProtocolFixture } from '../../test-support/capability-protocol-fixture.js';
import { createGlobalSchemaTestHarness, defaultMigrationsDir, runMigrations } from '../../test-support/global-schema-test-support.js';
import { SqliteConfigurationRepository } from './configuration-repository.js';
import { SqliteEvolutionRepository } from './evolution-repository.js';

const harness = createGlobalSchemaTestHarness();
afterEach(harness.cleanup);
function fixture(version?: 59) {
  const db = harness.databaseAt(`${harness.temporaryDirectory()}/sapilume.db`);
  const migrationsDir = version === undefined ? defaultMigrationsDir : harness.temporaryDirectory();
  if (version !== undefined) {
    for (const name of readdirSync(defaultMigrationsDir).filter((entry) => /^\d{4}_.+\.sql$/u.test(entry) && Number(entry.slice(0, 4)) <= version))
      copyFileSync(join(defaultMigrationsDir, name), join(migrationsDir, name));
  }
  runMigrations(db, migrationsDir);
  db.run("INSERT INTO uc_users VALUES ('user', 'en', 'done', 1, 1)");
  const settings = new EvolutionConfiguration(new SqliteConfigurationRepository(db));
  settings.configure({ mode: 'BOUNDED_AUTO', remoteAttemptBudget: 8 });
  const repository = new SqliteEvolutionRepository(db, settings);
  repository.createProgramme('user', 'programme', 1);
  const prepare = (seed = 17421, fresh = false) => {
    const { protocol: raw } = capabilityProtocolFixture();
    const protocol = { ...raw, generatorSeed: seed };
    const gap: CapabilityGap = {
      gapId: protocol.gapId,
      programmeId: 'programme',
      userId: 'user',
      problemClass: 'CHANGE_EXPLANATION_V1',
      revision: 1,
      generation: 1,
      candidateCount: 0,
      state: 'READY',
      trigger: 'USER_REQUEST',
      problemIds: [randomUUID()],
      episodes: [],
      causes: [{ kind: 'UNCERTAIN', reasonCode: 'EXPLICIT_MECHANISM_FIXTURE', evidenceRefs: [] }],
      goalEvidenceRefs: [{ sourceId: 'synthetic-goal', sourceRevisionId: 'synthetic-goal-r1', evidenceSpanId: 'synthetic-user-span' }],
      currentMethodRevisionIds: [],
      existingEvidenceGapId: null,
      improvementCriterion: 'CHANGE_ANALYSIS_ORACLE_V1',
      priority: { goalLinked: true, impact: 'UNKNOWN', verifiable: true, independentGroups: 0 },
      nextStep: 'BUILD_METHOD',
      stopCondition: 'THREE_CANDIDATES_OR_NO_INDEPENDENT_BENEFIT',
      factCutAtMs: 1,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    repository.saveCapabilityGap(gap, 0);
    const cases = generateChangeAnalysisCases(protocol, fresh ? (root) => repository.capabilityCaseGroupSeen(protocol.datasetId, root) : undefined);
    return { gap, protocol, cases };
  };
  return { db, repository, prepare, migrationsDir };
}

it('upgrades the lineage trigger atomically while preserving protected cases and the existing migration ledger', () => {
  const { db, repository, prepare, migrationsDir } = fixture(59);
  repository.freezeCapabilityProtocol({ programmeId: 'programme', ...prepare() });
  const cases = db.all('SELECT * FROM ev_capability_cases ORDER BY case_id');
  const ledger = db.all('SELECT * FROM sl_schema_migrations ORDER BY version');
  const trigger = db.get("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'ev_capability_case_seen_group'");
  db.exec(`CREATE TRIGGER reject_lineage_migration BEFORE UPDATE ON sl_schema_metadata
    WHEN NEW.schema_version = 60 BEGIN SELECT RAISE(ABORT, 'publication rejected'); END`);
  expect(() => runMigrations(db, defaultMigrationsDir)).toThrow('publication rejected');
  expect(db.get("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'ev_capability_case_seen_group'")).toEqual(trigger);
  expect(db.all('SELECT * FROM sl_schema_migrations ORDER BY version')).toEqual(ledger);
  expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 59 });
  db.exec('DROP TRIGGER reject_lineage_migration');
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75]);
  expect(db.all('SELECT * FROM sl_schema_migrations WHERE version <= 59 ORDER BY version')).toEqual(ledger);
  expect(db.all('SELECT * FROM ev_capability_cases ORDER BY case_id')).toEqual(cases);
  expect(db.get('SELECT schema_version FROM sl_schema_metadata')).toEqual({ schema_version: 75 });
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
  expect(runMigrations(db, defaultMigrationsDir)).toEqual([]);
  expect(() => runMigrations(db, migrationsDir)).toThrow();
});

it('preserves same-group and shared-lineage rejection across every training and hidden split', () => {
  const { db, repository, prepare } = fixture();
  const prepared = prepare();
  repository.freezeCapabilityProtocol({ programmeId: 'programme', ...prepared });
  const insert = (id: string, split: string, dataset: string, group: string, roots: string[]) =>
    db.run(
      `INSERT INTO ev_capability_cases (case_id, evaluation_id, dataset_id, root_group_id, root_lineage_hashes_json,
        family, condition_key, split, input_kind, content_state)
       VALUES (?, ?, ?, ?, ?, 'TIME_ALIGNMENT', 'lineage-check', ?, 'SYNTHETIC_PAYLOAD', 'CLEARED')`,
      id,
      prepared.protocol.evaluationId,
      dataset,
      group,
      JSON.stringify(roots),
      split,
    );
  for (const priorSplit of ['TRAINING', 'VERIFICATION', 'CONFIRMATION']) {
    for (const nextSplit of ['TRAINING', 'VERIFICATION', 'CONFIRMATION']) {
      for (const sameDataset of [false, true]) {
        for (const sameGroup of [false, true]) {
          for (const roots of [[], ['other'], ['shared'], ['other', 'shared']]) {
            db.exec('SAVEPOINT lineage_pair');
            try {
              insert('lineage-prior', priorSplit, 'lineage-dataset', 'lineage-group', ['shared']);
              const next = () =>
                insert('lineage-next', nextSplit, sameDataset ? 'lineage-dataset' : 'other-dataset', sameGroup ? 'lineage-group' : 'other-group', roots);
              const rejected = (priorSplit !== 'TRAINING' || nextSplit !== 'TRAINING') && ((sameDataset && sameGroup) || roots.includes('shared'));
              if (rejected) expect(next).toThrow('CAPABILITY_CASE_GROUP_ALREADY_SEEN');
              else expect(next).not.toThrow();
            } finally {
              db.exec('ROLLBACK TO lineage_pair; RELEASE lineage_pair');
            }
          }
        }
      }
    }
  }
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('freezes parent evaluation and protected cases before a producer exists, exposing only training materials', () => {
  const { db, repository, prepare } = fixture();
  const { gap, protocol, cases } = prepare();
  repository.freezeCapabilityProtocol({ programmeId: 'programme', protocol, cases });
  expect(db.get('SELECT target, state, candidate_id FROM ev_evaluations')).toEqual({ target: 'TASK_CAPABILITY_V1', state: 'PROPOSING', candidate_id: null });
  expect(repository.capabilityGap('user', gap.gapId)).toMatchObject({ revision: 2, candidateCount: 1 });
  expect(repository.capabilityProtocol(protocol.evaluationId)).toEqual(protocol);
  const materials = repository.capabilityTrainingMaterials(protocol.evaluationId);
  const hiddenIds = cases.filter((item) => item.split !== 'TRAINING').map((item) => item.caseId);
  expect(materials).toHaveLength(8);
  expect(materials.every((item) => !hiddenIds.includes(item.caseId))).toBe(true);
  expect(JSON.stringify(materials)).not.toContain('generatorSeed');
  expect(db.get('SELECT COUNT(*) AS count FROM se_sources')).toEqual({ count: 0 });
  expect(() => db.run("UPDATE ev_capability_protocols SET protocol_json = '{}' WHERE evaluation_id = ?", protocol.evaluationId)).toThrow(
    'CAPABILITY_PROTOCOL_IMMUTABLE',
  );
  expect(() => db.run("UPDATE ev_capability_cases SET oracle_json = '{}' WHERE case_id = ?", hiddenIds[0]!)).toThrow('CAPABILITY_CASE_CONTENT_IMMUTABLE');
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});

it('leaves a frozen retired generator readable as history but unavailable for current execution', () => {
  const { db, repository, prepare } = fixture();
  const prepared = prepare();
  repository.freezeCapabilityProtocol({ programmeId: 'programme', ...prepared });
  // Reconstruct the persisted input from the previous product generation in this isolated database.
  const historical = JSON.stringify({ ...prepared.protocol, generatorVersion: 'CHANGE_ANALYSIS_CASES_V1' });
  db.run('DROP TRIGGER ev_capability_protocol_immutable');
  db.run('UPDATE ev_capability_protocols SET protocol_json = ?, protocol_digest = ?', historical, createHash('sha256').update(historical).digest('hex'));
  expect(repository.capabilityProtocol(prepared.protocol.evaluationId)).toBeNull();
  expect(db.get('SELECT protocol_json FROM ev_capability_protocols')).toEqual({ protocol_json: historical });
});

it('rejects a reused group under new case/protocol UUIDs and rolls back the complete new parent and gap attempt', () => {
  const { db, repository, prepare } = fixture();
  const first = prepare();
  repository.freezeCapabilityProtocol({ programmeId: 'programme', ...first });
  db.run("UPDATE ev_evaluations SET state = 'CANCELLED' WHERE evaluation_id = ?", first.protocol.evaluationId);
  const next = prepare();
  expect(() => repository.freezeCapabilityProtocol({ programmeId: 'programme', ...next })).toThrow('CAPABILITY_CASE_GROUP_ALREADY_SEEN');
  expect(db.get('SELECT count(*) AS count FROM ev_evaluations')).toEqual({ count: 1 });
  expect(repository.capabilityGap('user', next.gap.gapId)).toMatchObject({ revision: 1, candidateCount: 0 });
  expect(repository.capabilityProtocol(next.protocol.evaluationId)).toBeNull();
});

it.each(['CALLS', 'TOKENS', 'TIME'] as const)('checks the frozen %s budget before any physical effect exists', (boundary) => {
  const { db, repository, prepare } = fixture();
  const prepared = prepare();
  const now = Date.now();
  const protocol = {
    ...prepared.protocol,
    createdAtMs: now,
    validUntilMs: now + 86400000,
    budget: {
      ...prepared.protocol.budget,
      maxModelCalls: boundary === 'CALLS' ? 0 : 1,
      maxTokens: boundary === 'TOKENS' ? 99 : 100,
      maxElapsedMs: boundary === 'TIME' ? 999 : 1000,
    },
  };
  repository.freezeCapabilityProtocol({ programmeId: 'programme', protocol, cases: prepared.cases });
  expect(repository.capabilityModelBudget(protocol.evaluationId, 1000)).toBe(false);
  expect(db.get('SELECT count(*) AS count FROM ev_model_attempts')).toEqual({ count: 0 });
});

it('clears more than 100 protocols in bounded quanta without forgetting consumed group identities or occupying materialized capacity', () => {
  const { db, repository, prepare } = fixture();
  for (let index = 0; index < 111; index += 1) {
    const prepared = prepare(10_000 + index, true);
    repository.freezeCapabilityProtocol({ programmeId: 'programme', ...prepared });
    db.run(
      "UPDATE ev_capability_cases SET consumption_state = 'CONSUMED', first_consumed_at_ms = 2 WHERE evaluation_id = ? AND split != 'TRAINING'",
      prepared.protocol.evaluationId,
    );
    db.run("UPDATE ev_evaluations SET state = 'CANCELLED' WHERE evaluation_id = ?", prepared.protocol.evaluationId);
    const before = db.get<{ count: number }>("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state = 'AVAILABLE'")!.count;
    expect(repository.reclaimEvaluationHistoryQuantum(20, true)).toBe('PROGRESS');
    const after = db.get<{ count: number }>("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state = 'AVAILABLE'")!.count;
    expect(before - after).toBeLessThanOrEqual(20);
    expect(repository.reclaimEvaluationHistoryQuantum(100, true)).toBe('SPACE');
  }
  expect(db.get("SELECT count(*) AS count FROM ev_evaluations WHERE retention_class = 'IDENTITY_ONLY'")).toEqual({ count: 111 });
  expect(db.get("SELECT count(*) AS count FROM ev_evaluations WHERE retention_class = 'MATERIALIZED'")).toEqual({ count: 0 });
  expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE consumption_state = 'CONSUMED'")).toEqual({ count: 3330 });
  expect(db.get("SELECT count(*) AS count FROM ev_capability_cases WHERE content_state != 'CLEARED'")).toEqual({ count: 0 });
  expect(db.get('SELECT count(*) AS count FROM ev_capability_protocols WHERE protocol_json IS NOT NULL')).toEqual({ count: 0 });
  const reused = prepare(10_000);
  expect(() => repository.freezeCapabilityProtocol({ programmeId: 'programme', ...reused })).toThrow('CAPABILITY_CASE_GROUP_ALREADY_SEEN');
  const fresh = prepare(12_345, true);
  expect(() => repository.freezeCapabilityProtocol({ programmeId: 'programme', ...fresh })).not.toThrow();
  expect(db.get("SELECT count(*) AS count FROM ev_evaluations WHERE retention_class = 'MATERIALIZED'")).toEqual({ count: 1 });
  expect(() => db.run("UPDATE ev_capability_cases SET consumption_state = 'UNSEEN', first_consumed_at_ms = NULL WHERE consumption_state = 'CONSUMED'")).toThrow(
    'CAPABILITY_CASE_CONSUMPTION_IMMUTABLE',
  );
  expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
});
