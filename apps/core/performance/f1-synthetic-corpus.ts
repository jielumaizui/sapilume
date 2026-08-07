import type { SqliteDatabase } from '../src/adapters/sqlite/database.js';

export const F1_SCALE = {
  sources: 300_000,
  evidenceSpans: 500_000,
  cognitionOperations: 250_000,
  activeCognitiveRevisions: 200_000,
  projects: 4,
  // F1 supports one Codex registration by schema; PROJECT_AGENT coverage is
  // still exercised against that real registration, not invented agent rows.
  agentRegistrations: 1,
  connectedCognitions: 1_000,
} as const;

export interface F1SyntheticCorpus {
  readonly projectId: string;
  readonly unrelatedProjectId: string;
  readonly changedCognitionId: string;
  readonly unchangedCognitionId: string;
  readonly counts: typeof F1_SCALE;
}

const id = (kind: string, index: number): string => `${kind}-${String(index).padStart(6, '0')}`;

/**
 * The F1 fixed-scale corpus is intentionally persisted in the production
 * owner tables. It contains no user content, uses a fixed seed vocabulary and
 * leaves no mock projection path for Hive to accidentally benchmark.
 */
export function seedF1SyntheticCorpus(db: SqliteDatabase): F1SyntheticCorpus {
  const now = 1_725_000_000_000;
  const sequence = (count: number): string =>
    `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;
  const six = (column = 'i'): string => `printf('%06d', ${column})`;
  db.exec(`
    INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
    VALUES ('project-1', 'Synthetic Project 1', ${now}, ${now}),
           ('project-2', 'Synthetic Project 2', ${now}, ${now}),
           ('project-3', 'Synthetic Project 3', ${now}, ${now}),
           ('project-4', 'Synthetic Project 4', ${now}, ${now});
    INSERT INTO uc_agent_registrations (agent_registration_id, agent_type, created_at_ms, updated_at_ms)
    VALUES ('agent-1', 'codex', ${now}, ${now});
    INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
    VALUES ('content-synthetic', 'sha256:synthetic-corpus', 'synthetic evidence payload', ${now});
    ${sequence(F1_SCALE.sources)}
    INSERT INTO se_sources (source_id, source_kind, source_key, project_id, project_status, source_generation, created_at_ms)
    SELECT 'source-' || ${six()}, 'MANUAL_FILE', 'synthetic-source-key-' || i,
           'project-' || ((i - 1) % ${F1_SCALE.projects} + 1), 'RESOLVED', 1, ${now} FROM n;
    ${sequence(F1_SCALE.sources)}
    INSERT INTO se_source_revisions
      (source_revision_id, source_id, parent_source_revision_id, revision_seq, project_id, revision_kind,
       completeness, turn_id, event_identity_key, acceptance_seq, native_turn_id, stop_cycle, stop_hook_active,
       content_id, agent_session_generation, permission_generation, deletion_generation_observed, occurred_at_ms,
       captured_at_ms, received_at_ms, committed_at_ms)
    SELECT 'source-revision-' || ${six()}, 'source-' || ${six()}, NULL, 1,
           'project-' || ((i - 1) % ${F1_SCALE.projects} + 1), 'MANUAL_FILE_IMPORTED', 'COMPLETE', NULL,
           'synthetic-source-event-' || i, i, NULL, NULL, NULL, 'content-synthetic', NULL, NULL, 0,
           NULL, NULL, ${now}, ${now} FROM n;
    ${sequence(F1_SCALE.evidenceSpans)}
    INSERT INTO se_evidence (evidence_id, source_revision_id, role, fragment_ordinal, project_id, agent_registration_id, created_at_ms)
    SELECT 'evidence-' || ${six()}, 'source-revision-' || ${six(`((i - 1) % ${F1_SCALE.sources} + 1)`)},
           'DOCUMENT', CASE WHEN i <= ${F1_SCALE.sources} THEN 1 ELSE 2 END,
           'project-' || (((i - 1) % ${F1_SCALE.sources}) % ${F1_SCALE.projects} + 1), NULL, ${now} FROM n;
    ${sequence(F1_SCALE.evidenceSpans)}
    INSERT INTO se_evidence_spans (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, line_start, line_end, created_at_ms)
    SELECT 'span-' || ${six()}, 'evidence-' || ${six()}, 0, 0, 'sha256:synthetic-corpus', NULL, NULL, ${now} FROM n;
    ${sequence(F1_SCALE.cognitionOperations)}
    INSERT INTO cg_triggers (trigger_id, kind, source_revision_id, target_span_refs_json, context_span_refs_json, observed_deletion_generation, processor_version, priority, created_at_ms, subject_key)
    SELECT 'trigger-' || ${six()}, 'EXPLICIT_COMMAND', NULL, NULL, NULL, 0, 'synthetic-f1-performance', 1, ${now}, NULL FROM n;
    ${sequence(F1_SCALE.cognitionOperations)}
    INSERT INTO cg_operations (operation_id, trigger_id, state, input_digest, permission_snapshot_json, interpretation_rounds, retry_count, next_run_at_ms, waiting_deadline_ms, last_error_code, claim_token, claimed_at_ms, lease_until_ms, result_revision_id, failure_code, created_at_ms, updated_at_ms, terminal_at_ms)
    SELECT 'operation-' || ${six()}, 'trigger-' || ${six()}, 'completed', 'sha256:synthetic-operation-' || i,
           NULL, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ${now}, ${now}, ${now} FROM n;
    ${sequence(F1_SCALE.activeCognitiveRevisions)}
    INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
    SELECT 'cognition-' || ${six()}, 'revision-' || ${six()}, 'ACTIVE', ${now} FROM n;
    ${sequence(F1_SCALE.activeCognitiveRevisions)}
    INSERT INTO cg_revisions (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope, scope_project_id, scope_agent_registration_id, allowed_influence_json, temporal_validity, uncertainty, assertion, created_by_operation_id, scope_authorization_kind, scope_authorization_command_id, created_at_ms, deleted_at_ms, delete_reason_code)
    SELECT 'revision-' || ${six()}, 'cognition-' || ${six()}, 1, 'Synthetic cognition ' || i, 'ProjectDecision',
           CASE WHEN i % 10 = 0 THEN 'USER_GLOBAL' WHEN i % 10 = 1 THEN 'PROJECT_AGENT' ELSE 'PROJECT' END,
           'project-1', CASE WHEN i % 10 = 1 THEN 'agent-1' ELSE NULL END, '["RETRIEVAL"]', 'STANDING', 'LOW', 'USER_CONFIRMED',
           'operation-' || ${six(`((i - 1) % ${F1_SCALE.cognitionOperations} + 1)`)},
           CASE WHEN i % 10 = 0 THEN 'COMMAND_TEXT' ELSE NULL END,
           CASE WHEN i % 10 = 0 THEN 'synthetic-command-' || i ELSE NULL END, ${now}, NULL, NULL FROM n;
    ${sequence(F1_SCALE.activeCognitiveRevisions)}
    INSERT INTO cg_revision_evidence (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
    SELECT 'revision-' || ${six()}, 'span-' || ${six()}, 'source-revision-' || ${six()}, 'BASIS', 0 FROM n;
    ${sequence(F1_SCALE.connectedCognitions - 1)}
    INSERT INTO cg_semantic_relations (relation_id, revision_id, related_revision_id, relation, created_by_operation_id, created_at_ms)
    SELECT 'relation-' || ${six()}, 'revision-' || ${six()}, 'revision-' || ${six('i + 1')}, 'NARROWS',
           'operation-' || ${six()}, ${now} FROM n;
  `);
  return {
    projectId: 'project-1',
    unrelatedProjectId: 'project-4',
    changedCognitionId: id('cognition', 1),
    unchangedCognitionId: id('cognition', F1_SCALE.activeCognitiveRevisions),
    counts: F1_SCALE,
  };
}
