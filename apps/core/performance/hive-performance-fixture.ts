import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { SqliteDatabase } from '../src/adapters/sqlite/database.js';
import { openDatabase } from '../src/composition/database-platform-policy.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { SqliteCognitionQualityStore } from '../src/adapters/sqlite/cognition-quality-store.js';
import { CognitionQuality } from '../src/modules/cognition/cognition-quality.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { SqliteCognitionProblemHistoryStore } from '../src/adapters/sqlite/cognition-problem-history-store.js';

const INSERT_BATCH_SIZE = 1_000;
const APPLICABILITY = JSON.stringify({
  summary: 'Hive performance',
  activities: [],
  objects: [],
  toolsTechnologies: ['Sapilume'],
  environments: [],
  audiences: [],
});

const HIVE_OWNER_TABLES = [
  ['cg_triggers', 'trigger_id'],
  ['cg_operations', 'operation_id'],
  ['cg_cognitions', 'cognition_id'],
  ['cg_revisions', 'cognitive_revision_id'],
  ['cg_admission_decisions', 'admission_decision_id'],
  ['cg_relations', 'relation_id'],
  ['cg_quality_finding_versions', 'finding_key, finding_version'],
  ['cg_quality_finding_cognitions', 'finding_key, finding_version, cognition_id'],
  ['cg_quality_finding_heads', 'finding_key'],
  ['cg_quality_current_finding_cognitions', 'cognition_id, finding_key'],
  ['cg_quality_cognition_summary', 'cognition_id'],
  ['cg_owner_state', 'owner_id'],
] as const;

export async function canonicalHiveOwnerDigest(database: SqliteDatabase): Promise<string> {
  const digest = createHash('sha256');
  let rowCount = 0;
  for (const [table, orderBy] of HIVE_OWNER_TABLES) {
    digest.update(`${table}\n`);
    for (const row of database.iterate<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY ${orderBy}`)) {
      digest.update(JSON.stringify(row));
      digest.update('\n');
      rowCount += 1;
      if (rowCount % 20_000 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  }
  return `sha256:${digest.digest('hex')}`;
}

interface HiveFixtureNode {
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly ordinal: number;
}

interface HiveFixtureRelation {
  readonly relationId: string;
  readonly decisionId: string;
  readonly fromRevisionId: string;
  readonly toRevisionId: string;
  readonly ordinal: number;
}

function insertNodes(database: SqliteDatabase, nodes: readonly HiveFixtureNode[]): void {
  for (let offset = 0; offset < nodes.length; offset += INSERT_BATCH_SIZE) {
    const payload = JSON.stringify(nodes.slice(offset, offset + INSERT_BATCH_SIZE));
    database.run(
      `INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle_state, created_at_ms)
       SELECT json_extract(value, '$.cognitionId'), NULL, 'ACTIVE', json_extract(value, '$.ordinal')
       FROM json_each(?)`,
      payload,
    );
    database.run(
      `INSERT INTO cg_revisions (
         cognitive_revision_id, cognition_id, revision_no, statement, cognition_type,
         applicability_json, allowed_influence_json, temporal_validity, uncertainty,
         assertion_status, created_by_operation_id, lifecycle_state, created_at_ms
       )
       SELECT json_extract(value, '$.revisionId'), json_extract(value, '$.cognitionId'),
              1, 'Hive cognition ' || json_extract(value, '$.ordinal'), 'WorldClaim',
              ?, '["RETRIEVAL"]', 'STANDING', 0.1,
              'AUTO_DERIVED', 'hive-performance-operation', 'ACTIVE', json_extract(value, '$.ordinal')
       FROM json_each(?)`,
      APPLICABILITY,
      payload,
    );
    database.run(
      `UPDATE cg_cognitions
       SET current_revision_id = json_extract(node.value, '$.revisionId')
       FROM json_each(?) AS node
       WHERE cognition_id = json_extract(node.value, '$.cognitionId')`,
      payload,
    );
  }
}

function insertRelations(database: SqliteDatabase, relations: readonly HiveFixtureRelation[]): void {
  for (let offset = 0; offset < relations.length; offset += INSERT_BATCH_SIZE) {
    const payload = JSON.stringify(relations.slice(offset, offset + INSERT_BATCH_SIZE));
    database.run(
      `INSERT INTO cg_admission_decisions (
         admission_decision_id, operation_id, proposal_id, decision, reason_code,
         explanation, result_cognition_id, result_revision_id, created_at_ms
       )
       SELECT json_extract(value, '$.decisionId'), 'hive-performance-operation', NULL,
              'ACCEPT', 'PERFORMANCE_FIXTURE', NULL, NULL, NULL, json_extract(value, '$.ordinal')
       FROM json_each(?)`,
      payload,
    );
    database.run(
      `INSERT INTO cg_relations (
         relation_id, from_revision_id, to_revision_id, relation_type,
         admission_decision_id, created_by_operation_id, explanation,
         lifecycle_state, created_at_ms
       )
       SELECT json_extract(value, '$.relationId'), json_extract(value, '$.fromRevisionId'),
              json_extract(value, '$.toRevisionId'), 'SUPPORTS',
              json_extract(value, '$.decisionId'), 'hive-performance-operation', NULL,
              'ACTIVE', json_extract(value, '$.ordinal')
       FROM json_each(?)`,
      payload,
    );
  }
}

export function appendCanonicalHiveComponent(input: {
  readonly database: SqliteDatabase;
  readonly store: ReadModelStore;
  readonly prefix: string;
  readonly startOrdinal: number;
  readonly count: number;
  readonly relationKind: 'none' | 'chain' | 'star';
}): void {
  const nodeId = (index: number) => `${input.prefix}-cognition-${index.toString().padStart(6, '0')}`;
  const revisionId = (index: number) => `${input.prefix}-revision-${index.toString().padStart(6, '0')}`;
  const relationCount = input.relationKind === 'none' ? 0 : Math.max(0, input.count - 1);
  input.database.transaction(() => {
    for (let offset = 0; offset < input.count; offset += 10_000) {
      const nodes = Array.from({ length: Math.min(10_000, input.count - offset) }, (_, index) => {
        const ordinal = offset + index;
        return { cognitionId: nodeId(ordinal), revisionId: revisionId(ordinal), ordinal: input.startOrdinal + ordinal };
      });
      insertNodes(input.database, nodes);
      input.store.recordOwnerChanges(
        nodes.map((node) => ({
          space: 'hive',
          ownerKind: 'COGNITION',
          ownerObjectId: node.cognitionId,
          dueAtMs: 0,
          createdAtMs: node.ordinal,
          summaryDelta: 0,
        })),
      );
    }
    for (let offset = 0; offset < relationCount; offset += 10_000) {
      const relations = Array.from({ length: Math.min(10_000, relationCount - offset) }, (_, index) => {
        const ordinal = offset + index + 1;
        return {
          relationId: `${input.prefix}-relation-${(ordinal - 1).toString().padStart(6, '0')}`,
          decisionId: `${input.prefix}-decision-${(ordinal - 1).toString().padStart(6, '0')}`,
          fromRevisionId: revisionId(input.relationKind === 'star' ? 0 : ordinal - 1),
          toRevisionId: revisionId(ordinal),
          ordinal: input.startOrdinal + ordinal - 1,
        };
      });
      insertRelations(input.database, relations);
      input.store.recordOwnerChanges(
        relations.map((relation) => ({
          space: 'hive',
          ownerKind: 'RELATION',
          ownerObjectId: relation.relationId,
          dueAtMs: 0,
          createdAtMs: relation.ordinal,
          summaryDelta: 0,
        })),
      );
    }
    input.database.run(
      `UPDATE cg_owner_state
       SET watermark = watermark + ?, context_watermark = context_watermark + ?
       WHERE owner_id = 1`,
      input.count,
      relationCount,
    );
  });
}

export async function buildCanonicalHiveCorpus(
  dataDir: string,
  count: number,
  relationKind: 'none' | 'chain' | 'star',
  qualityState: 'CURRENT' | 'PENDING',
): Promise<string> {
  const database = openDatabase(join(dataDir, 'sapilume.db'), 5_000);
  try {
    runMigrations(database, defaultMigrationsDir);
    database.run(`INSERT INTO uc_users VALUES ('user-1', 'en', 'done', 1, 1)`);
    database.run(
      `INSERT INTO cg_triggers (
         trigger_id, kind, observed_deletion_generation, processor_version, priority, created_at_ms
       ) VALUES ('hive-performance-trigger', 'EXPLICIT_COMMAND', 0, 'p1r07-hive-performance-v1', 1, 1)`,
    );
    database.run(
      `INSERT INTO cg_operations (
         operation_id, trigger_id, state, input_digest, created_at_ms, updated_at_ms, terminal_at_ms
       ) VALUES (
         'hive-performance-operation', 'hive-performance-trigger', 'completed',
         'hive-performance', 1, 1, 1
       )`,
    );
    const store = new ReadModelStore(database);
    appendCanonicalHiveComponent({
      database,
      store,
      prefix: 'cold',
      startOrdinal: 2,
      count,
      relationKind,
    });
    if (qualityState === 'CURRENT') await convergeQualityOwner(database);
    if (database.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_cognitions')?.count !== count) {
      throw new Error('canonical Hive performance corpus is incomplete');
    }
    const expectedRelations = relationKind === 'none' ? 0 : count - 1;
    if (database.get<{ count: number }>('SELECT COUNT(*) AS count FROM cg_relations')?.count !== expectedRelations) {
      throw new Error('canonical Hive relation performance corpus is incomplete');
    }
    const history = new SqliteCognitionProblemHistoryStore(database);
    const page = history.page();
    if (page !== null) {
      if (page.rows.length !== 0) throw new Error('Hive corpus unexpectedly contains historical episodes');
      history.advance(page.after, page.rows);
    }
    return await canonicalHiveOwnerDigest(database);
  } finally {
    database.close();
  }
}

async function convergeQualityOwner(database: SqliteDatabase): Promise<void> {
  const store = new SqliteCognitionQualityStore(database, new ReadModelStore(database));
  const quality = new CognitionQuality({ repository: store, claimLeaseMs: 60_000 });
  for (let batch = 0; batch < 10_000; batch += 1) {
    const state = database.get<{
      status: string;
      due_at_ms: number;
      sweep_stage: string;
      lease_until_ms: number | null;
    }>(
      `SELECT status, due_at_ms, sweep_stage, lease_until_ms
       FROM cg_quality_evaluation_state WHERE state_id=1`,
    );
    const wallClockMs = Date.now();
    const claimAtMs = state?.status === 'PENDING' && state.lease_until_ms === null ? Math.max(wallClockMs, state.due_at_ms) : wallClockMs;
    const claim = quality.claimDue(claimAtMs, 1)[0];
    if (claim === undefined) {
      throw new Error(
        `quality owner stopped before the canonical Hive corpus was current: ${JSON.stringify({
          batch,
          wallClockMs,
          claimAtMs,
          state,
        })}`,
      );
    }
    await quality.executeClaim(claim, new AbortController().signal);
    if (database.get<{ sweep_stage: string }>('SELECT sweep_stage FROM cg_quality_evaluation_state WHERE state_id=1')?.sweep_stage === 'IDLE') return;
    if (batch % 16 === 15) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  throw new Error('quality owner exceeded the canonical Hive corpus batch denominator');
}
