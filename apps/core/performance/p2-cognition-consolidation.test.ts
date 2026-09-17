import { mkdtempSync, rmSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../src/composition/paths.js';
import { scheduleConsolidationCuts } from '../src/modules/cognition/cognition-consolidation-worker.js';
import { CognitionConfiguration } from '../src/modules/cognition/cognition-configuration.js';
import { ReadModelStore } from '../src/support/read-models/read-model-store.js';
import { SqliteCognitionRepository } from '../src/adapters/sqlite/cognition-repository.js';
import { SqliteConfigurationRepository } from '../src/adapters/sqlite/configuration-repository.js';
import { openDatabase } from '../src/adapters/sqlite/database.js';
import { runMigrations } from '../src/adapters/sqlite/migrations.js';
import { productionResourceCleanupPolicy } from '../src/support/resource-cleanup.js';

const EPISODES = 64;
const HEADS_PER_EPISODE = 64;
const EXPECTED_CUTS = EPISODES * (HEADS_PER_EPISODE / 8);
const SCHEDULE_BUDGET_MS = 5_000;
const MERGE_BUDGET_MS = 5_000;
const directory = mkdtempSync(join(tmpdir(), 'sapilume-consolidation-performance-'));
const database = (() => {
  try {
    return openDatabase(join(directory, 'sapilume.db'), 5_000);
  } catch (error) {
    if (process.platform !== 'win32') throw error;
    return productionResourceCleanupPolicy.rethrow(error, 'consolidation performance fixture initialization failed', [
      () => rmSync(directory, { recursive: true, force: true }),
    ]);
  }
})();
let repository: SqliteCognitionRepository;

beforeAll(() => {
  runMigrations(database, defaultMigrationsDir);
  database.run(`INSERT INTO uc_users VALUES ('user-1','en','done',1,1)`);
  database.run(
    `INSERT INTO se_sources
    (source_id,user_id,source_kind,stable_origin_key,source_generation,lifecycle_state,created_at_ms)
    VALUES ('source-1','user-1','FILE',?,1,'ACTIVE',1)`,
    Buffer.from('performance-source'),
  );
  database.run(
    `INSERT INTO se_content_objects
    (content_id,sha256,byte_length,payload,created_at_ms) VALUES ('content-1',?,4,?,1)`,
    'a'.repeat(64),
    Buffer.from('test'),
  );
  database.run(`INSERT INTO se_source_revisions
    (source_revision_id,source_id,revision_seq,revision_kind,completeness,content_id,
     permission_generation_observed,deletion_generation_observed,committed_at_ms)
    VALUES ('source-revision-1','source-1',1,'FILE_IMPORTED','COMPLETE','content-1',0,0,1)`);
  database.run(`INSERT INTO se_evidence
    (evidence_id,source_revision_id,role,fragment_ordinal,created_at_ms)
    VALUES ('evidence-1','source-revision-1','DOCUMENT',0,1)`);
  database.run(
    `INSERT INTO se_evidence_spans
    (evidence_span_id,evidence_id,start_utf8_byte,end_utf8_byte,quote_sha256,created_at_ms)
    VALUES ('span-1','evidence-1',0,4,?,1)`,
    'a'.repeat(64),
  );
  database.transaction(() => {
    for (let episode = 0; episode < EPISODES; episode += 1) {
      const suffix = String(episode).padStart(3, '0');
      const subject = `subject-${suffix}`;
      const episodeId = `episode-${suffix}`;
      const operation = `seed-operation-${suffix}`;
      database.run(
        `INSERT INTO cg_distillation_states
        (subject_key,subject_kind,processor_version,created_at_ms,updated_at_ms)
        VALUES (?,'CONVERSATION_STREAM','performance-v1',1,1)`,
        subject,
      );
      database.run(
        `INSERT INTO cg_conversation_episodes
        (episode_id,subject_key,episode_seq,status,start_seq,end_seq,boundary_reason_code,
         open_claim_span_refs_json,processor_version,created_at_ms,updated_at_ms,closed_at_ms)
        VALUES (?,?,1,'CLOSED',1,64,'PERFORMANCE_COMPLETE','[]','performance-v1',1,1,1)`,
        episodeId,
        subject,
      );
      database.run(
        `INSERT INTO cg_triggers
        (trigger_id,kind,target_span_refs_json,context_span_refs_json,observed_deletion_generation,
         processor_version,priority,subject_key,created_at_ms)
        VALUES (?,'AUTOMATIC_WINDOW','[]','[]',0,'performance-v1',1,?,1)`,
        `seed-trigger-${suffix}`,
        subject,
      );
      database.run(
        `INSERT INTO cg_operations
        (operation_id,trigger_id,state,input_digest,priority,created_at_ms,updated_at_ms,terminal_at_ms)
        VALUES (?,?,'completed','seed',1,1,1,1)`,
        operation,
        `seed-trigger-${suffix}`,
      );
      database.run(
        `INSERT INTO cg_coverage_segments
        (segment_id,subject_key,episode_id,contract_version,channel,kind,start_seq,end_seq,
         scan_through_seq,partial_through_ordinal,source_revision_refs_json,evidence_span_refs_json,
         window_status,window_result_json,boundary_review_json,operation_id,created_at_ms)
        VALUES (?,?,?,'P2_EPISODE_V1','AUTOMATIC','COVERED',1,64,64,0,
         '["source-revision-1"]','["span-1"]','COVERED',
         '{"kind":"COVERED_NO_CANDIDATE","reasonCode":"PERFORMANCE"}',
         '{"decision":"CLOSE","reasonCode":"PERFORMANCE","openClaimSpanIds":[],"revisitTrigger":null}',?,1)`,
        `segment-${suffix}`,
        subject,
        episodeId,
        operation,
      );
      for (let head = 0; head < HEADS_PER_EPISODE; head += 1) {
        const id = `${suffix}-${String(head).padStart(3, '0')}`;
        database.run(
          `INSERT INTO cg_cognitions
          (cognition_id,current_revision_id,lifecycle_state,created_at_ms)
          VALUES (?,NULL,'ACTIVE',1)`,
          `cognition-${id}`,
        );
        database.run(
          `INSERT INTO cg_revisions
          (cognitive_revision_id,cognition_id,revision_no,statement,cognition_type,
           applicability_json,allowed_influence_json,temporal_validity,uncertainty,
           assertion_status,created_by_operation_id,lifecycle_state,created_at_ms)
          VALUES (?,?,1,?,'WorldClaim',?,'["RETRIEVAL"]','STANDING',0.1,
           'AUTO_DERIVED',?,'ACTIVE',1)`,
          `revision-${id}`,
          `cognition-${id}`,
          `performance claim ${id}`,
          '{"summary":"performance","activities":[],"objects":[],"toolsTechnologies":[],"environments":[],"audiences":[]}',
          operation,
        );
        database.run(`UPDATE cg_cognitions SET current_revision_id=? WHERE cognition_id=?`, `revision-${id}`, `cognition-${id}`);
        database.run(
          `INSERT INTO cg_revision_evidence
          (cognitive_revision_id,evidence_span_id,source_revision_id,link_role,ordinal)
          VALUES (?,'span-1','source-revision-1','BASIS',0)`,
          `revision-${id}`,
        );
        database.run(
          `INSERT INTO cg_proposals
          (proposal_id,proposal_identity,operation_id,canonical_statement,statement_digest,
           cognition_type,applicability_json,allowed_influence_json,temporal_validity,uncertainty,
           assertion_status,disposition,cognition_id,created_at_ms)
          VALUES (?,?,?,?,'digest','WorldClaim',?,'["RETRIEVAL"]','STANDING',0.1,
           'AUTO_DERIVED','COMMITTED',?,1)`,
          `proposal-${id}`,
          `identity-${id}`,
          operation,
          `performance claim ${id}`,
          '{"summary":"performance","activities":[],"objects":[],"toolsTechnologies":[],"environments":[],"audiences":[]}',
          `cognition-${id}`,
        );
      }
    }
    database.run(`UPDATE cg_owner_state SET active_head_count=? WHERE owner_id=1`, EPISODES * HEADS_PER_EPISODE);
  });
  repository = new SqliteCognitionRepository(database, new ReadModelStore(database));
}, 30_000);

afterAll(() => {
  productionResourceCleanupPolicy.run('consolidation performance fixture cleanup failed', [
    () => database.close(),
    () => rmSync(directory, { recursive: true, force: true }),
  ]);
});

describe('P2-03B/C consolidation and semantic merge backlog performance', () => {
  it('materializes bounded cuts and atomically merges every eight-head group', () => {
    const dependencies = {
      repository,
      configuration: new CognitionConfiguration(new SqliteConfigurationRepository(database)),
      policy: { snapshot: () => null, frozen: () => null, prepared: () => undefined },
    };
    const started = performance.now();
    let cuts = 0;
    for (let episode = 0; episode < EPISODES; episode += 1) {
      const suffix = String(episode).padStart(3, '0');
      cuts += scheduleConsolidationCuts(dependencies, `episode-${suffix}`, `subject-${suffix}`, 2).length;
    }
    const durationMs = performance.now() - started;
    expect(cuts).toBe(EXPECTED_CUTS);
    expect(database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM cg_operations WHERE operation_kind='CONSOLIDATION'`)?.count).toBe(EXPECTED_CUTS);
    expect(
      database.get<{ maxHeads: number; maxSpans: number }>(
        `SELECT MAX(json_array_length(input_revision_ids_json)) AS maxHeads,
              MAX(json_array_length(evidence_span_refs_json)) AS maxSpans
       FROM cg_consolidation_cuts`,
      ),
    ).toEqual({ maxHeads: 8, maxSpans: 1 });
    expect(durationMs).toBeLessThan(SCHEDULE_BUDGET_MS);

    const planned = database.all<{
      operation_id: string;
      input_revision_ids_json: string;
    }>(`SELECT operation_id,input_revision_ids_json FROM cg_consolidation_cuts ORDER BY cut_id`);
    const mergeStarted = performance.now();
    repository.transact(() => {
      planned.forEach((cut, index) => {
        const revisionIds = JSON.parse(cut.input_revision_ids_json) as string[];
        const heads = new Map(repository.listRevisionHeads(revisionIds).map((head) => [head.revisionId, head]));
        const parents = revisionIds.map((revisionId) => {
          const head = heads.get(revisionId);
          if (head === undefined) throw new Error('PERFORMANCE_HEAD_MISSING');
          return { cognitionId: head.cognitionId, revisionId };
        });
        repository.commitMultiHeadMerge({
          revisionId: `merged-revision-${index}`,
          cognitionId: parents[0]!.cognitionId,
          revisionNo: 2,
          statement: `merged performance claim ${index}`,
          type: 'WorldClaim',
          applicability: {
            summary: 'performance',
            activities: [],
            objects: [],
            toolsTechnologies: [],
            environments: [],
            audiences: [],
          },
          allowedInfluence: ['RETRIEVAL'],
          temporalValidity: { kind: 'STANDING' },
          uncertainty: 0.1,
          assertion: 'AUTO_DERIVED',
          createdByOperationId: cut.operation_id,
          parents,
          basisSpanRefs: [
            {
              evidenceSpanId: 'span-1',
              sourceRevisionId: 'source-revision-1',
              ordinal: 0,
            },
          ],
          createdAtMs: 3,
        });
      });
    });
    const mergeDurationMs = performance.now() - mergeStarted;
    expect(database.get('SELECT active_head_count AS count FROM cg_owner_state')).toEqual({ count: EXPECTED_CUTS });
    expect(database.get(`SELECT COUNT(*) AS count FROM cg_revision_parents WHERE relation='MERGES'`)).toEqual({
      count: EPISODES * HEADS_PER_EPISODE,
    });
    expect(mergeDurationMs).toBeLessThan(MERGE_BUDGET_MS);
  }, 20_000);
});
