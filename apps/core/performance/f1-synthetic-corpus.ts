import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../src/adapters/sqlite/database.js';
import type { TemporalValidity } from '../src/modules/cognition/cognition-model-port.js';
import type { ContextReasonCode } from '../src/modules/context/context-contract.js';

/** The fixed corpus identity required by the F1 exit plan. */
export const F1_SYNTHETIC_CORPUS_SEED = 'sapilume-f1-v1';
export const F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS = 1_725_000_000_000;

export const F1_SCALE = {
  sources: 300_000,
  evidenceSpans: 500_000,
  cognitionOperations: 250_000,
  activeCognitiveRevisions: 200_000,
  projects: 20,
  /** Disconnected codex / fixture-01…04 registrations, never real Connectors. */
  agentRegistrations: 4,
  withdrawnDeletedCognitiveRevisions: 1_000,
  connectedCognitions: 1_000,
} as const;

/** Co-prime with the Project/scope distribution, so every fixed query spans it. */
export const F1_CONTEXT_TOPIC_COUNT = 499;

const SYNTHETIC_EVIDENCE_PAYLOAD = `Synthetic F1 evidence payload (${F1_SYNTHETIC_CORPUS_SEED}).`;
const SYNTHETIC_EVIDENCE_SHA256 = `sha256:${createHash('sha256')
  .update(SYNTHETIC_EVIDENCE_PAYLOAD, 'utf8')
  .digest('hex')}`;

export interface F1SyntheticCorpus {
  readonly seed: typeof F1_SYNTHETIC_CORPUS_SEED;
  readonly projectId: string;
  readonly unrelatedProjectId: string;
  readonly changedCognitionId: string;
  readonly unchangedCognitionId: string;
  readonly withdrawnDeletedCognitionId: string;
  readonly fixtureAgentRegistrationIds: readonly string[];
  readonly temporalMarkers: readonly F1TemporalMarker[];
  readonly counts: typeof F1_SCALE;
}

export interface F1TemporalMarker {
  readonly caseId:
    | 'STANDING'
    | 'EFFECTIVE_FROM_PAST'
    | 'EFFECTIVE_FROM_BOUNDARY'
    | 'EFFECTIVE_FROM_FUTURE'
    | 'EXPIRES_AT_FUTURE'
    | 'EXPIRES_AT_BOUNDARY'
    | 'EFFECTIVE_DURING_BEFORE'
    | 'EFFECTIVE_DURING_INSIDE'
    | 'EFFECTIVE_DURING_AFTER';
  readonly agentRegistrationId: string;
  readonly cognitionId: string;
  readonly revisionId: string;
  readonly projectId: string;
  readonly taskText: string;
  readonly statement: string;
  readonly temporalValidity: TemporalValidity;
  readonly expectedOutcome: 'INCLUDED' | 'EXCLUDED';
  readonly expectedReasonCode: ContextReasonCode;
}

const id = (kind: string, index: number): string => `${kind}-${String(index).padStart(6, '0')}`;

const TEMPORAL_CASES = [
  {
    caseId: 'STANDING',
    indexOffset: 0,
    taskSuffix: 'standing',
    temporalValidity: { kind: 'STANDING' },
    expectedOutcome: 'INCLUDED',
    expectedReasonCode: 'INCLUDED_TEMPORAL_MATCH',
  },
  {
    caseId: 'EFFECTIVE_FROM_PAST',
    indexOffset: 1,
    taskSuffix: 'effectivepast',
    temporalValidity: {
      kind: 'EFFECTIVE_FROM',
      effectiveFromMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS - 1,
    },
    expectedOutcome: 'INCLUDED',
    expectedReasonCode: 'INCLUDED_TEMPORAL_MATCH',
  },
  {
    caseId: 'EFFECTIVE_FROM_BOUNDARY',
    indexOffset: 2,
    taskSuffix: 'effectiveboundary',
    temporalValidity: {
      kind: 'EFFECTIVE_FROM',
      effectiveFromMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS,
    },
    expectedOutcome: 'INCLUDED',
    expectedReasonCode: 'INCLUDED_TEMPORAL_MATCH',
  },
  {
    caseId: 'EFFECTIVE_FROM_FUTURE',
    indexOffset: 3,
    taskSuffix: 'effectivefuture',
    temporalValidity: {
      kind: 'EFFECTIVE_FROM',
      effectiveFromMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 1,
    },
    expectedOutcome: 'EXCLUDED',
    expectedReasonCode: 'EXCLUDED_NOT_YET_EFFECTIVE',
  },
  {
    caseId: 'EXPIRES_AT_FUTURE',
    indexOffset: 4,
    taskSuffix: 'expiresfuture',
    temporalValidity: {
      kind: 'EXPIRES_AT',
      expiresAtMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 1,
    },
    expectedOutcome: 'INCLUDED',
    expectedReasonCode: 'INCLUDED_TEMPORAL_MATCH',
  },
  {
    caseId: 'EXPIRES_AT_BOUNDARY',
    indexOffset: 5,
    taskSuffix: 'expiresboundary',
    temporalValidity: {
      kind: 'EXPIRES_AT',
      expiresAtMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS,
    },
    expectedOutcome: 'EXCLUDED',
    expectedReasonCode: 'EXCLUDED_TEMPORALLY_EXPIRED',
  },
  {
    caseId: 'EFFECTIVE_DURING_INSIDE',
    indexOffset: 6,
    taskSuffix: 'temporalpair',
    temporalValidity: {
      kind: 'EFFECTIVE_DURING',
      effectiveFromMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS - 1,
      expiresAtMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 1,
    },
    expectedOutcome: 'INCLUDED',
    expectedReasonCode: 'INCLUDED_TEMPORAL_MATCH',
  },
  {
    caseId: 'EFFECTIVE_DURING_AFTER',
    indexOffset: 7,
    taskSuffix: 'durationexpired',
    temporalValidity: {
      kind: 'EFFECTIVE_DURING',
      effectiveFromMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS - 2,
      expiresAtMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS,
    },
    expectedOutcome: 'EXCLUDED',
    expectedReasonCode: 'EXCLUDED_TEMPORALLY_EXPIRED',
  },
] as const;

// Same Project as each Agent's DURING_INSIDE marker, but a distinct revision
// that originally belongs to the same temporal kind. This preserves the
// 200k corpus distribution while creating a same statement/type/scope pair.
const DURING_BEFORE_INDICES = [47, 55, 63, 71] as const;

function temporalColumns(value: TemporalValidity): {
  readonly kind: TemporalValidity['kind'];
  readonly effectiveFromMs: number | null;
  readonly expiresAtMs: number | null;
} {
  return value.kind === 'STANDING'
    ? { kind: value.kind, effectiveFromMs: null, expiresAtMs: null }
    : value.kind === 'EFFECTIVE_FROM'
      ? { kind: value.kind, effectiveFromMs: value.effectiveFromMs, expiresAtMs: null }
      : value.kind === 'EXPIRES_AT'
        ? { kind: value.kind, effectiveFromMs: null, expiresAtMs: value.expiresAtMs }
        : {
            kind: value.kind,
            effectiveFromMs: value.effectiveFromMs,
            expiresAtMs: value.expiresAtMs,
          };
}

function temporalMarkers(): F1TemporalMarker[] {
  return Array.from({ length: F1_SCALE.agentRegistrations }, (_, agentIndex) => {
    const agentNumber = agentIndex + 1;
    const agentRegistrationId = `agent-fixture-${String(agentNumber).padStart(2, '0')}`;
    const prefix = `fixturea${String(agentNumber).padStart(2, '0')}`;
    const baseIndex = agentIndex * 8 + 1;
    const regular = TEMPORAL_CASES.map((entry) => {
      const index = baseIndex + entry.indexOffset;
      const taskText = `${prefix}${entry.taskSuffix}`;
      return {
        caseId: entry.caseId,
        agentRegistrationId,
        cognitionId: id('cognition', index),
        revisionId: id('revision', index),
        projectId: `project-${((index - 1) % F1_SCALE.projects) + 1}`,
        taskText,
        statement: `${F1_SYNTHETIC_CORPUS_SEED} ${taskText}`,
        temporalValidity: entry.temporalValidity,
        expectedOutcome: entry.expectedOutcome,
        expectedReasonCode: entry.expectedReasonCode,
      } satisfies F1TemporalMarker;
    });
    const beforeIndex = DURING_BEFORE_INDICES[agentIndex] as number;
    const pairText = `${prefix}temporalpair`;
    return [
      ...regular,
      {
        caseId: 'EFFECTIVE_DURING_BEFORE',
        agentRegistrationId,
        cognitionId: id('cognition', beforeIndex),
        revisionId: id('revision', beforeIndex),
        projectId: `project-${((beforeIndex - 1) % F1_SCALE.projects) + 1}`,
        taskText: pairText,
        statement: `${F1_SYNTHETIC_CORPUS_SEED} ${pairText}`,
        temporalValidity: {
          kind: 'EFFECTIVE_DURING',
          effectiveFromMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 1,
          expiresAtMs: F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS + 2,
        },
        expectedOutcome: 'EXCLUDED',
        expectedReasonCode: 'EXCLUDED_NOT_YET_EFFECTIVE',
      } satisfies F1TemporalMarker,
    ];
  }).flat();
}

/**
 * The F1 fixed-scale corpus is intentionally persisted in the production
 * owner tables. It contains no user content, uses the fixed F1 seed vocabulary,
 * and includes real scope/type/lifecycle variation without a mock projection
 * path for Hive to accidentally benchmark.
 */
export function seedF1SyntheticCorpus(db: SqliteDatabase): F1SyntheticCorpus {
  const now = F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS;
  const sequence = (count: number): string =>
    `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;
  const six = (column = 'i'): string => `printf('%06d', ${column})`;
  const fixtureAgentId = (column = 'i'): string =>
    `'agent-fixture-' || printf('%02d', ((${column} - 1) % ${F1_SCALE.agentRegistrations}) + 1)`;
  const projectAgentFixtureId = (column = 'i'): string =>
    `'agent-fixture-' || printf('%02d', (((${column} - 1) / 8) % ${F1_SCALE.agentRegistrations}) + 1)`;
  db.exec(`
    ${sequence(F1_SCALE.projects)}
    INSERT INTO uc_projects (project_id, name, created_at_ms, updated_at_ms)
    SELECT 'project-' || i, 'Synthetic Project ' || i, ${now}, ${now} FROM n;
    ${sequence(F1_SCALE.agentRegistrations)}
    INSERT INTO uc_agent_registrations
      (agent_registration_id, agent_type, agent_instance_key, created_at_ms, updated_at_ms)
    SELECT 'agent-fixture-' || printf('%02d', i), 'codex', 'fixture-' || printf('%02d', i), ${now}, ${now}
    FROM n;
    ${sequence(F1_SCALE.agentRegistrations)}
    INSERT INTO uc_agent_connection_preferences (agent_registration_id, preference, updated_at_ms)
    SELECT 'agent-fixture-' || printf('%02d', i), 'disabled', ${now} FROM n;
    INSERT INTO se_content_objects (content_id, sha256, payload, created_at_ms)
    VALUES ('content-synthetic', '${SYNTHETIC_EVIDENCE_SHA256}', '${SYNTHETIC_EVIDENCE_PAYLOAD}', ${now});
    ${sequence(F1_SCALE.sources)}
    INSERT INTO se_sources (source_id, source_kind, source_key, project_id, project_status, source_generation, created_at_ms)
    SELECT 'source-' || ${six()},
           CASE WHEN (i - 1) % 4 < 2 THEN 'AGENT_CONVERSATION' ELSE 'MANUAL_FILE' END,
           '${F1_SYNTHETIC_CORPUS_SEED}-source-key-' || i,
           'project-' || ((i - 1) % ${F1_SCALE.projects} + 1), 'RESOLVED', 1, ${now} FROM n;
    ${sequence(F1_SCALE.sources)}
    INSERT INTO se_conversation_sources
      (source_id, turn_id, agent_registration_id, connector_installation_id, native_session_id, native_turn_id, created_at_ms)
    SELECT 'source-' || ${six()}, NULL, ${fixtureAgentId()}, '${F1_SYNTHETIC_CORPUS_SEED}-installation',
           '${F1_SYNTHETIC_CORPUS_SEED}-session-' || i, NULL, ${now}
    FROM n
    WHERE (i - 1) % 4 < 2;
    ${sequence(F1_SCALE.sources)}
    INSERT INTO se_source_revisions
      (source_revision_id, source_id, parent_source_revision_id, revision_seq, project_id, revision_kind,
       completeness, turn_id, event_identity_key, acceptance_seq, native_turn_id, stop_cycle, stop_hook_active,
       content_id, agent_session_generation, permission_generation, deletion_generation_observed, occurred_at_ms,
       captured_at_ms, received_at_ms, committed_at_ms)
    SELECT 'source-revision-' || ${six()}, 'source-' || ${six()}, NULL, 1,
           'project-' || ((i - 1) % ${F1_SCALE.projects} + 1),
           CASE WHEN (i - 1) % 4 < 2 THEN 'USER_PROMPT_SUBMITTED' ELSE 'MANUAL_FILE_IMPORTED' END,
           'COMPLETE', NULL, '${F1_SYNTHETIC_CORPUS_SEED}-source-event-' || i, i,
           CASE WHEN (i - 1) % 4 < 2 THEN '${F1_SYNTHETIC_CORPUS_SEED}-native-turn-' || i ELSE NULL END,
           NULL, NULL, 'content-synthetic', NULL, NULL, 0,
           NULL, NULL, ${now}, ${now} FROM n;
    ${sequence(F1_SCALE.evidenceSpans)}
    INSERT INTO se_evidence (evidence_id, source_revision_id, role, fragment_ordinal, project_id, agent_registration_id, created_at_ms)
    SELECT 'evidence-' || ${six()}, 'source-revision-' || ${six(`((i - 1) % ${F1_SCALE.sources} + 1)`)},
           CASE
             WHEN (((i - 1) % ${F1_SCALE.sources}) % 4) < 2 THEN 'USER'
             ELSE 'DOCUMENT'
           END,
           CASE WHEN i <= ${F1_SCALE.sources} THEN 1 ELSE 2 END,
           'project-' || (((i - 1) % ${F1_SCALE.sources}) % ${F1_SCALE.projects} + 1),
           CASE
             WHEN (((i - 1) % ${F1_SCALE.sources}) % 4) < 2 THEN ${fixtureAgentId()}
             ELSE NULL
           END,
           ${now} FROM n;
    ${sequence(F1_SCALE.evidenceSpans)}
    INSERT INTO se_evidence_spans (evidence_span_id, evidence_id, start_utf8_byte, end_utf8_byte, quote_sha256, line_start, line_end, created_at_ms)
    SELECT 'span-' || ${six()}, 'evidence-' || ${six()}, 0,
           (SELECT length(CAST(payload AS BLOB)) FROM se_content_objects WHERE content_id = 'content-synthetic'),
           (SELECT sha256 FROM se_content_objects WHERE content_id = 'content-synthetic'),
           NULL, NULL, ${now} FROM n;
    ${sequence(F1_SCALE.cognitionOperations)}
    INSERT INTO cg_triggers (trigger_id, kind, source_revision_id, target_span_refs_json, context_span_refs_json, observed_deletion_generation, processor_version, priority, created_at_ms, subject_key)
    SELECT 'trigger-' || ${six()}, 'EXPLICIT_COMMAND',
           'source-revision-' || ${six(`((i - 1) % ${F1_SCALE.sources} + 1)`)},
           NULL, NULL, 0, 'synthetic-f1-performance', 1, ${now}, NULL FROM n;
    ${sequence(F1_SCALE.cognitionOperations)}
    INSERT INTO cg_operations (operation_id, trigger_id, state, input_digest, permission_snapshot_json, interpretation_rounds, retry_count, next_run_at_ms, waiting_deadline_ms, last_error_code, claim_token, claimed_at_ms, lease_until_ms, result_revision_id, failure_code, created_at_ms, updated_at_ms, terminal_at_ms)
    SELECT 'operation-' || ${six()}, 'trigger-' || ${six()}, 'completed', 'sha256:synthetic-operation-' || i,
           NULL, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ${now}, ${now}, ${now} FROM n;
    ${sequence(F1_SCALE.activeCognitiveRevisions)}
    INSERT INTO cg_explicit_commands
      (command_id, operation_id, channel, command_kind, command_text, project_id,
       caller_idempotency_key, target_hint_json, final_result, final_cognition_id,
       created_at_ms, finalized_at_ms)
    SELECT '${F1_SYNTHETIC_CORPUS_SEED}-command-' || i,
           'operation-' || ${six()}, 'BROWSER', 'REMEMBER',
           'Use this across all projects.',
           'project-' || ((i - 1) % ${F1_SCALE.projects} + 1),
           '${F1_SYNTHETIC_CORPUS_SEED}-global-' || i, NULL, 'SAVED',
           'cognition-' || ${six()}, ${now}, ${now}
    FROM n
    WHERE (i - 1) % 4 < 2 AND i % 10 = 0;
    ${sequence(F1_SCALE.activeCognitiveRevisions)}
    INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
    SELECT 'cognition-' || ${six()}, 'revision-' || ${six()}, 'ACTIVE', ${now} FROM n;
    ${sequence(F1_SCALE.activeCognitiveRevisions)}
    INSERT INTO cg_revisions (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope, scope_project_id, scope_agent_registration_id, allowed_influence_json, temporal_validity, effective_from_ms, expires_at_ms, uncertainty, assertion, created_by_operation_id, scope_authorization_kind, scope_authorization_command_id, created_at_ms, deleted_at_ms, delete_reason_code)
    SELECT 'revision-' || ${six()}, 'cognition-' || ${six()}, 1,
           '${F1_SYNTHETIC_CORPUS_SEED} cognition topic' || printf('%03d', ((i - 1) % ${F1_CONTEXT_TOPIC_COUNT}) + 1),
           CASE (i - 1) % 4
             WHEN 0 THEN 'UserPreference'
             WHEN 1 THEN 'ProjectDecision'
             WHEN 2 THEN 'WorldClaim'
             ELSE 'ProcedureHypothesis'
           END,
           CASE
             WHEN (i - 1) % 4 >= 2 THEN 'PROJECT'
             WHEN i % 10 = 0 THEN 'USER_GLOBAL'
             WHEN i % 8 = 1 THEN 'PROJECT_AGENT'
             ELSE 'PROJECT'
           END,
           'project-' || ((i - 1) % ${F1_SCALE.projects} + 1),
           CASE WHEN (i - 1) % 4 < 2 AND i % 8 = 1 THEN ${projectAgentFixtureId()} ELSE NULL END,
           CASE (i - 1) % 4
             WHEN 0 THEN '["RETRIEVAL","EXPRESSION"]'
             WHEN 1 THEN '["RETRIEVAL","REASONING","PLANNING"]'
             WHEN 2 THEN '["RETRIEVAL","REASONING"]'
             ELSE '["EVOLUTION_INPUT"]'
           END,
           CASE (i - 1) % 8
             WHEN 0 THEN 'STANDING'
             WHEN 1 THEN 'EFFECTIVE_FROM'
             WHEN 2 THEN 'EFFECTIVE_FROM'
             WHEN 3 THEN 'EFFECTIVE_FROM'
             WHEN 4 THEN 'EXPIRES_AT'
             WHEN 5 THEN 'EXPIRES_AT'
             WHEN 6 THEN 'EFFECTIVE_DURING'
             ELSE 'EFFECTIVE_DURING'
           END,
           CASE (i - 1) % 8
             WHEN 1 THEN ${now - 1}
             WHEN 2 THEN ${now}
             WHEN 3 THEN ${now + 1}
             WHEN 6 THEN ${now - 1}
             WHEN 7 THEN ${now - 2}
             ELSE NULL
           END,
           CASE (i - 1) % 8
             WHEN 4 THEN ${now + 1}
             WHEN 5 THEN ${now}
             WHEN 6 THEN ${now + 1}
             WHEN 7 THEN ${now}
             ELSE NULL
           END,
           'LOW',
           CASE WHEN (i - 1) % 4 < 2 THEN 'USER_CONFIRMED' ELSE 'SOURCE_ASSERTED_UNVERIFIED' END,
           'operation-' || ${six(`((i - 1) % ${F1_SCALE.cognitionOperations} + 1)`)},
           CASE WHEN (i - 1) % 4 < 2 AND i % 10 = 0 THEN 'COMMAND_TEXT' ELSE NULL END,
           CASE WHEN (i - 1) % 4 < 2 AND i % 10 = 0 THEN '${F1_SYNTHETIC_CORPUS_SEED}-command-' || i ELSE NULL END,
           ${now}, NULL, NULL FROM n;
    ${sequence(F1_SCALE.activeCognitiveRevisions)}
    INSERT INTO cg_revision_evidence (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
    SELECT 'revision-' || ${six()}, 'span-' || ${six()}, 'source-revision-' || ${six()}, 'BASIS', 0 FROM n;
    ${sequence(F1_SCALE.connectedCognitions - 1)}
    INSERT INTO cg_semantic_relations (relation_id, revision_id, related_revision_id, relation, created_by_operation_id, created_at_ms)
    SELECT 'relation-' || ${six()}, 'revision-' || ${six()}, 'revision-' || ${six('i + 1')}, 'NARROWS',
           'operation-' || ${six()}, ${now} FROM n;
    ${sequence(F1_SCALE.withdrawnDeletedCognitiveRevisions)}
    INSERT INTO cg_cognitions (cognition_id, current_revision_id, lifecycle, created_at_ms)
    SELECT 'withdrawn-cognition-' || ${six()}, 'withdrawn-revision-' || ${six()}, 'WITHDRAWN', ${now} FROM n;
    ${sequence(F1_SCALE.withdrawnDeletedCognitiveRevisions)}
    INSERT INTO cg_revisions (cognitive_revision_id, cognition_id, revision_no, statement, type, effective_scope, scope_project_id, scope_agent_registration_id, allowed_influence_json, temporal_validity, effective_from_ms, expires_at_ms, uncertainty, assertion, created_by_operation_id, scope_authorization_kind, scope_authorization_command_id, created_at_ms, deleted_at_ms, delete_reason_code)
    SELECT 'withdrawn-revision-' || ${six()}, 'withdrawn-cognition-' || ${six()}, 1,
           '${F1_SYNTHETIC_CORPUS_SEED} withdrawn cognition ' || i, 'WorldClaim', 'PROJECT',
           'project-' || ((i - 1) % ${F1_SCALE.projects} + 1), NULL, '["RETRIEVAL","REASONING"]',
           'STANDING', NULL, NULL, 'LOW', 'SOURCE_ASSERTED_UNVERIFIED',
           'operation-' || ${six(`((i - 1) % ${F1_SCALE.cognitionOperations} + 1)`)},
           NULL, NULL, ${now}, ${now + 1}, 'SOURCE_DELETED' FROM n;
    ${sequence(F1_SCALE.withdrawnDeletedCognitiveRevisions)}
    INSERT INTO cg_revision_evidence (cognitive_revision_id, evidence_span_id, source_revision_id, link_role, ordinal)
    SELECT 'withdrawn-revision-' || ${six()}, 'span-' || ${six()}, 'source-revision-' || ${six()}, 'BASIS', 0 FROM n;
  `);
  const markers = temporalMarkers();
  for (const marker of markers) {
    const temporal = temporalColumns(marker.temporalValidity);
    const updated = db.run(
      `UPDATE cg_revisions
       SET statement = ?, type = 'UserPreference', effective_scope = 'PROJECT_AGENT',
           scope_agent_registration_id = ?, allowed_influence_json = '["RETRIEVAL","EXPRESSION"]',
           temporal_validity = ?, effective_from_ms = ?, expires_at_ms = ?,
           uncertainty = 'LOW', assertion = 'USER_CONFIRMED',
           scope_authorization_kind = NULL, scope_authorization_command_id = NULL
       WHERE cognitive_revision_id = ?`,
      marker.statement,
      marker.agentRegistrationId,
      temporal.kind,
      temporal.effectiveFromMs,
      temporal.expiresAtMs,
      marker.revisionId,
    );
    if (updated.changes !== 1) {
      throw new Error(`F1 temporal marker revision missing: ${marker.revisionId}`);
    }
  }
  return {
    seed: F1_SYNTHETIC_CORPUS_SEED,
    projectId: 'project-1',
    unrelatedProjectId: `project-${F1_SCALE.projects}`,
    changedCognitionId: id('cognition', 1),
    unchangedCognitionId: id('cognition', F1_SCALE.activeCognitiveRevisions),
    withdrawnDeletedCognitionId: id('withdrawn-cognition', 1),
    fixtureAgentRegistrationIds: Array.from(
      { length: F1_SCALE.agentRegistrations },
      (_, index) => `agent-fixture-${String(index + 1).padStart(2, '0')}`,
    ),
    temporalMarkers: markers,
    counts: F1_SCALE,
  };
}

/**
 * Seeds only the rebuildable Support projection from the already-seeded
 * canonical Cognition rows. Context still re-checks every returned reference
 * through the Cognition and SourceEvidence owners, so this cannot become a
 * second source of truth in the benchmark.
 */
export function seedF1LexicalProjection(db: SqliteDatabase): void {
  const now = F1_SYNTHETIC_CORPUS_REFERENCE_TIME_MS;
  db.exec(`
    INSERT INTO app_cognition_fts
      (statement, revision_id, cognition_id, type, effective_scope, scope_project_id, scope_agent_registration_id)
    SELECT revision.statement, revision.cognitive_revision_id, revision.cognition_id, revision.type,
           revision.effective_scope, revision.scope_project_id, revision.scope_agent_registration_id
    FROM cg_revisions AS revision
    JOIN cg_cognitions AS cognition ON cognition.cognition_id = revision.cognition_id
    WHERE cognition.current_revision_id = revision.cognitive_revision_id
      AND cognition.lifecycle = 'ACTIVE'
      AND revision.deleted_at_ms IS NULL;
    INSERT INTO app_cognition_fts_work_receipts
      (revision_id, cognition_id, supersedes_revision_id, status, created_at_ms, applied_at_ms)
    SELECT revision.cognitive_revision_id, revision.cognition_id, NULL, 'done', ${now}, ${now}
    FROM cg_revisions AS revision
    JOIN cg_cognitions AS cognition ON cognition.cognition_id = revision.cognition_id
    WHERE cognition.current_revision_id = revision.cognitive_revision_id
      AND cognition.lifecycle = 'ACTIVE'
      AND revision.deleted_at_ms IS NULL;
    UPDATE app_cognition_fts_watermark
    SET applied_receipt_seq = (
          SELECT COALESCE(MAX(receipt_seq), 0) FROM app_cognition_fts_work_receipts
        ),
        updated_at_ms = ${now}
    WHERE watermark_id = 1;
  `);
}
