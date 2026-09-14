-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
-- P3-01: Run-first native-turn history. Agent Runtime owns Run, Exposure and
-- content-free fact links; Context continues to own frozen Pack content.

-- SQLite cannot widen an existing CHECK in place. legacy_alter_table keeps
-- existing preview foreign keys pointed at the replacement table name while
-- foreign-key enforcement is intentionally disabled by the migration owner.
PRAGMA legacy_alter_table = ON;
ALTER TABLE dl_lifecycle_participant_results RENAME TO dl_lifecycle_participant_results_v33;
ALTER TABLE dl_lifecycle_operations RENAME TO dl_lifecycle_operations_v33;

CREATE TABLE dl_lifecycle_operations (
  operation_id TEXT PRIMARY KEY,
  operation_kind TEXT NOT NULL CHECK (operation_kind IN (
    'DELETE_SOURCE_KEEP_COGNITION', 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS',
    'DELETE_AGENT_DATA', 'REVOKE_DATA_USE', 'DELETE_AGENT_RUN'
  )),
  target_type TEXT NOT NULL,
  target_key TEXT NOT NULL,
  source_id TEXT REFERENCES se_sources (source_id),
  data_use_kind TEXT,
  agent_registration_id TEXT,
  connector_installation_id TEXT,
  native_session_id TEXT,
  native_turn_id TEXT,
  deletion_generation INTEGER CHECK (deletion_generation IS NULL OR deletion_generation >= 1),
  source_generation INTEGER CHECK (source_generation IS NULL OR source_generation >= 1),
  permission_generation INTEGER CHECK (permission_generation IS NULL OR permission_generation >= 0),
  status TEXT NOT NULL CHECK (status IN ('WAITING', 'PARTIAL', 'FAILED', 'COMPLETED')),
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  failed_at_ms INTEGER,
  agent_run_id TEXT,
  request_fingerprint TEXT,
  CHECK ((status = 'COMPLETED') = (completed_at_ms IS NOT NULL)),
  CHECK ((status = 'FAILED') = (failed_at_ms IS NOT NULL)),
  CHECK ((operation_kind = 'DELETE_AGENT_RUN') =
    (target_type = 'agent_run' AND source_id IS NULL AND agent_run_id IS NOT NULL
      AND request_fingerprint IS NOT NULL AND length(request_fingerprint) = 64
      AND request_fingerprint NOT GLOB '*[^0-9a-f]*'
      AND source_generation IS NULL))
);

INSERT INTO dl_lifecycle_operations (
  operation_id, operation_kind, target_type, target_key, source_id,
  data_use_kind, agent_registration_id, connector_installation_id,
  native_session_id, native_turn_id, deletion_generation, source_generation,
  permission_generation, status, created_at_ms, completed_at_ms, failed_at_ms,
  agent_run_id, request_fingerprint
)
SELECT operation_id, operation_kind, target_type, target_key, source_id,
       data_use_kind, agent_registration_id, connector_installation_id,
       native_session_id, native_turn_id, deletion_generation, source_generation,
       permission_generation, status, created_at_ms, completed_at_ms, failed_at_ms,
       NULL, NULL
FROM dl_lifecycle_operations_v33;

CREATE TABLE dl_lifecycle_participant_results (
  operation_id TEXT NOT NULL REFERENCES dl_lifecycle_operations (operation_id) ON DELETE CASCADE,
  participant_name TEXT NOT NULL,
  participant_order INTEGER NOT NULL CHECK (participant_order >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  due_at_ms INTEGER NOT NULL,
  last_error_code TEXT,
  claim_token TEXT,
  lease_until_ms INTEGER,
  completed_at_ms INTEGER,
  failed_at_ms INTEGER,
  PRIMARY KEY (operation_id, participant_name),
  CHECK ((status = 'processing') = (claim_token IS NOT NULL AND lease_until_ms IS NOT NULL))
);
INSERT INTO dl_lifecycle_participant_results SELECT * FROM dl_lifecycle_participant_results_v33;
DROP TABLE dl_lifecycle_participant_results_v33;
DROP TABLE dl_lifecycle_operations_v33;
PRAGMA legacy_alter_table = OFF;

CREATE INDEX dl_lifecycle_participants_due
  ON dl_lifecycle_participant_results (status, due_at_ms, participant_order, operation_id);
CREATE INDEX dl_lifecycle_operations_source
  ON dl_lifecycle_operations (source_id, created_at_ms DESC, operation_id DESC);
CREATE INDEX dl_lifecycle_operations_completed
  ON dl_lifecycle_operations (status, completed_at_ms, operation_id);
CREATE INDEX dl_lifecycle_operations_agent_run
  ON dl_lifecycle_operations (agent_run_id, created_at_ms DESC, operation_id DESC);

CREATE TABLE ar_run_coordination_records_next (
  run_id TEXT PRIMARY KEY,
  run_key TEXT NOT NULL UNIQUE,
  turn_id TEXT UNIQUE,
  restore_epoch INTEGER NOT NULL CHECK (restore_epoch >= 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  fidelity TEXT NOT NULL CHECK (fidelity = 'TURN_BOUNDED'),
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL CHECK (agent_session_generation >= 1),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  initial_context_eligible INTEGER NOT NULL CHECK (initial_context_eligible IN (0, 1)),
  context_permission_generation INTEGER NOT NULL CHECK (context_permission_generation >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  refresh_limit INTEGER NOT NULL DEFAULT 2 CHECK (refresh_limit BETWEEN 0 AND 2),
  context_config_revision INTEGER NOT NULL DEFAULT 0 CHECK (context_config_revision >= 0),
  context_timeout_ms INTEGER NOT NULL DEFAULT 1500 CHECK (context_timeout_ms BETWEEN 250 AND 1500),
  context_max_items INTEGER NOT NULL DEFAULT 20 CHECK (context_max_items BETWEEN 1 AND 20),
  context_max_chars INTEGER NOT NULL DEFAULT 2200 CHECK (context_max_chars BETWEEN 256 AND 2200),
  observability TEXT NOT NULL CHECK (observability IN ('OBSERVABLE', 'UNOBSERVABLE')),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'ENDED')),
  stop_observed_at_ms INTEGER,
  close_reason TEXT CHECK (close_reason IS NULL OR close_reason IN (
    'NATIVE_TURN_END', 'RESTORE', 'LEGACY_TERMINAL'
  )),
  stop_event_id TEXT,
  terminal_event_id TEXT,
  run_stop_result TEXT,
  created_at_ms INTEGER NOT NULL,
  last_observed_at_ms INTEGER NOT NULL,
  closed_at_ms INTEGER,
  CHECK ((state = 'OPEN' AND close_reason IS NULL AND closed_at_ms IS NULL)
      OR (state = 'ENDED' AND close_reason IS NOT NULL AND closed_at_ms IS NOT NULL))
);

INSERT INTO ar_run_coordination_records_next (
  run_id, run_key, turn_id, restore_epoch, revision, fidelity,
  agent_registration_id, connector_installation_id, agent_session_generation,
  native_session_id, native_turn_id, initial_context_eligible,
  context_permission_generation, deletion_generation_observed,
  refresh_limit, context_config_revision, context_timeout_ms, context_max_items, context_max_chars,
  observability, state, stop_observed_at_ms, close_reason,
  stop_event_id, terminal_event_id, run_stop_result,
  created_at_ms, last_observed_at_ms, closed_at_ms
)
SELECT
  run.run_id, 'legacy:' || run.run_id, run.turn_id,
  (SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1),
  1, 'TURN_BOUNDED', run.agent_registration_id, run.connector_installation_id,
  run.agent_session_generation, run.native_session_id, run.native_turn_id,
  CASE WHEN EXISTS (
    SELECT 1 FROM ar_context_delivery_results AS delivery WHERE delivery.run_id = run.run_id
  ) THEN 1 ELSE 0 END,
  run.context_permission_generation, run.deletion_generation_observed,
  2, 0, 1500, 20, 2200,
  'UNOBSERVABLE',
  CASE WHEN run.state IN ('ENDED', 'DISCARDED_BY_RESTORE') THEN 'ENDED' ELSE 'OPEN' END,
  CASE WHEN run.state = 'STOP_OBSERVED' THEN COALESCE(run.closed_at_ms, run.created_at_ms) ELSE NULL END,
  CASE WHEN run.state = 'DISCARDED_BY_RESTORE' THEN 'RESTORE'
       WHEN run.state = 'ENDED' THEN 'LEGACY_TERMINAL'
       ELSE NULL END,
  NULL, NULL, run.run_stop_result,
  run.created_at_ms, run.created_at_ms,
  CASE WHEN run.state IN ('ENDED', 'DISCARDED_BY_RESTORE')
       THEN COALESCE(run.closed_at_ms, run.created_at_ms) ELSE NULL END
FROM ar_run_coordination_records AS run;

DROP TABLE ar_run_coordination_records;
ALTER TABLE ar_run_coordination_records_next RENAME TO ar_run_coordination_records;

CREATE TABLE ar_context_delivery_results_next (
  exposure_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ar_run_coordination_records (run_id) ON DELETE CASCADE,
  request_id TEXT NOT NULL UNIQUE,
  attempt_no INTEGER NOT NULL CHECK (attempt_no BETWEEN 1 AND 3),
  request_kind TEXT NOT NULL CHECK (request_kind IN ('INITIAL', 'EXPLICIT_REFRESH')),
  base_exposure_id TEXT,
  request_fingerprint TEXT NOT NULL CHECK (length(request_fingerprint) >= 1),
  status TEXT NOT NULL CHECK (status IN ('PREPARING', 'SETTLED')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN (
    'PREPARED', 'EMPTY', 'TIMEOUT', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED'
  )),
  detail_code TEXT,
  context_pack_identity TEXT,
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  context_permission_generation INTEGER NOT NULL CHECK (context_permission_generation >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  agent_session_generation INTEGER NOT NULL CHECK (agent_session_generation >= 1),
  handoff TEXT NOT NULL CHECK (handoff IN ('NOT_ATTEMPTED', 'UNCONFIRMED', 'REPORTED', 'FAILED')),
  handoff_success_report_id TEXT,
  handoff_success_at_ms INTEGER,
  handoff_failure_report_id TEXT,
  handoff_failure_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  settled_at_ms INTEGER,
  UNIQUE (run_id, attempt_no),
  CHECK ((base_exposure_id IS NULL) = (request_kind = 'INITIAL')),
  CHECK ((status = 'PREPARING' AND outcome IS NULL AND detail_code IS NULL
          AND context_pack_identity IS NULL AND duration_ms IS NULL AND settled_at_ms IS NULL
          AND handoff = 'NOT_ATTEMPTED')
      OR (status = 'SETTLED' AND outcome IS NOT NULL AND duration_ms IS NOT NULL AND settled_at_ms IS NOT NULL)),
  CHECK ((outcome IN ('PREPARED', 'EMPTY') AND context_pack_identity IS NOT NULL)
      OR (outcome IS NULL OR outcome IN ('TIMEOUT', 'INDEX_STALE', 'UNAVAILABLE', 'REJECTED'))
         AND context_pack_identity IS NULL),
  CHECK ((outcome = 'PREPARED' AND handoff IN ('UNCONFIRMED', 'REPORTED', 'FAILED'))
      OR (outcome IS NULL OR outcome <> 'PREPARED') AND handoff = 'NOT_ATTEMPTED'),
  CHECK ((handoff_success_report_id IS NULL) = (handoff_success_at_ms IS NULL)),
  CHECK ((handoff_failure_report_id IS NULL) = (handoff_failure_at_ms IS NULL))
);

INSERT INTO ar_context_delivery_results_next (
  exposure_id, run_id, request_id, attempt_no, request_kind, base_exposure_id,
  request_fingerprint, status, outcome, detail_code, context_pack_identity, duration_ms,
  context_permission_generation, deletion_generation_observed, agent_session_generation,
  handoff, handoff_success_report_id, handoff_success_at_ms,
  handoff_failure_report_id, handoff_failure_at_ms, created_at_ms, settled_at_ms
)
SELECT
  delivery.delivery_id, delivery.run_id, 'legacy-initial:' || delivery.delivery_id,
  1, 'INITIAL', NULL, 'legacy:' || delivery.delivery_id, 'SETTLED', delivery.outcome, NULL,
  delivery.context_pack_identity, delivery.duration_ms,
  run.context_permission_generation, run.deletion_generation_observed, run.agent_session_generation,
  CASE WHEN delivery.outcome = 'PREPARED' THEN 'UNCONFIRMED' ELSE 'NOT_ATTEMPTED' END,
  NULL, NULL, NULL, NULL, delivery.created_at_ms, delivery.created_at_ms
FROM ar_context_delivery_results AS delivery
JOIN ar_run_coordination_records AS run ON run.run_id = delivery.run_id;

DROP TABLE ar_context_delivery_results;
ALTER TABLE ar_context_delivery_results_next RENAME TO ar_context_delivery_results;

CREATE TABLE ar_run_fact_links (
  link_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ar_run_coordination_records (run_id) ON DELETE CASCADE,
  exposure_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('SOURCE_TURN', 'SOURCE_RESULT', 'CONTEXT_COGNITION')),
  source_id TEXT,
  source_revision_id TEXT,
  evidence_span_id TEXT,
  native_session_id TEXT,
  native_turn_id TEXT,
  cognition_id TEXT,
  cognitive_revision_id TEXT,
  ordinal INTEGER CHECK (ordinal IS NULL OR ordinal BETWEEN 0 AND 19),
  created_at_ms INTEGER NOT NULL,
  CHECK ((kind IN ('SOURCE_TURN', 'SOURCE_RESULT')
          AND exposure_id IS NULL
          AND source_id IS NOT NULL AND source_revision_id IS NOT NULL AND evidence_span_id IS NOT NULL
          AND native_session_id IS NOT NULL AND native_turn_id IS NOT NULL
          AND cognition_id IS NULL AND cognitive_revision_id IS NULL AND ordinal IS NULL)
      OR (kind = 'CONTEXT_COGNITION'
          AND exposure_id IS NOT NULL
          AND source_id IS NULL AND source_revision_id IS NULL AND evidence_span_id IS NULL
          AND native_session_id IS NULL AND native_turn_id IS NULL
          AND cognition_id IS NOT NULL AND cognitive_revision_id IS NOT NULL AND ordinal IS NOT NULL)),
  UNIQUE (exposure_id, ordinal)
);

INSERT INTO ar_run_fact_links (
  link_id, run_id, exposure_id, kind, cognition_id, cognitive_revision_id, ordinal, created_at_ms
)
SELECT 'legacy-context:' || item.pack_id || ':' || item.ordinal,
       pack.run_id, delivery.exposure_id, 'CONTEXT_COGNITION',
       item.cognition_id, item.cognitive_revision_id, item.ordinal, pack.created_at_ms
FROM ct_context_pack_items AS item
JOIN ct_context_packs AS pack ON pack.pack_id = item.pack_id
JOIN ar_context_delivery_results AS delivery
  ON delivery.run_id = pack.run_id AND delivery.context_pack_identity = pack.pack_identity;

CREATE TABLE ct_context_packs_next (
  pack_id TEXT PRIMARY KEY,
  pack_identity TEXT NOT NULL UNIQUE,
  request_identity TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL,
  exposure_id TEXT NOT NULL UNIQUE,
  agent_registration_id TEXT NOT NULL REFERENCES uc_agent_registrations (agent_registration_id),
  connector_installation_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL CHECK (agent_session_generation >= 1),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  context_permission_generation INTEGER NOT NULL CHECK (context_permission_generation >= 0),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  cognition_watermark INTEGER NOT NULL CHECK (cognition_watermark >= 0),
  renderer_version TEXT NOT NULL,
  rendered_content TEXT NOT NULL,
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  evaluated_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  invalidated_at_ms INTEGER,
  invalidation_reason TEXT,
  legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1)),
  evidence_answer_state TEXT NOT NULL DEFAULT 'UNAVAILABLE_HISTORICAL' CHECK (evidence_answer_state IN (
    'ANSWER', 'ABSTAIN', 'EVIDENCE_LIST_ONLY', 'UNAVAILABLE_HISTORICAL'
  )),
  evidence_answer_reason_code TEXT CHECK (evidence_answer_reason_code IS NULL OR evidence_answer_reason_code IN (
    'INSUFFICIENT_EVIDENCE', 'NO_EVIDENCE', 'QUESTION_UNAVAILABLE',
    'PROFILE_UNAVAILABLE', 'PERMISSION_REQUIRED', 'QUALIFICATION_REQUIRED',
    'QUALIFICATION_EXPIRED', 'OWNER_STALE', 'OUTPUT_BUDGET', 'MODEL_FAILURE'
  )),
  evidence_qualification_id TEXT,
  evidence_binding_digest TEXT CHECK (evidence_binding_digest IS NULL OR (
    length(evidence_binding_digest) = 64 AND evidence_binding_digest NOT GLOB '*[^0-9a-f]*'
  )),
  evidence_retrieval_mode TEXT CHECK (evidence_retrieval_mode IS NULL OR (
    evidence_retrieval_mode GLOB 'L[01]V[01]N[01]R[01]' AND length(evidence_retrieval_mode) = 8
  )),
  evidence_permission_id TEXT,
  evidence_permission_generation INTEGER CHECK (evidence_permission_generation IS NULL OR evidence_permission_generation >= 1)
);

INSERT INTO ct_context_packs_next (
  pack_id, pack_identity, request_identity, run_id, exposure_id,
  agent_registration_id, connector_installation_id, agent_session_generation,
  native_session_id, native_turn_id, context_permission_generation,
  deletion_generation_observed, cognition_watermark, renderer_version,
  rendered_content, truncated, evaluated_at_ms, created_at_ms,
  invalidated_at_ms, invalidation_reason, legacy, evidence_answer_state,
  evidence_answer_reason_code, evidence_qualification_id, evidence_binding_digest,
  evidence_retrieval_mode, evidence_permission_id, evidence_permission_generation
)
SELECT pack.pack_id, pack.pack_identity, pack.request_identity, pack.run_id,
       COALESCE(delivery.exposure_id, 'legacy-pack:' || pack.pack_id),
       pack.agent_registration_id, pack.connector_installation_id, pack.agent_session_generation,
       pack.native_session_id, pack.native_turn_id, pack.context_permission_generation,
       pack.deletion_generation_observed, pack.cognition_watermark, pack.renderer_version,
       pack.rendered_content, pack.truncated, pack.evaluated_at_ms, pack.created_at_ms,
       pack.invalidated_at_ms, pack.invalidation_reason, 1, pack.evidence_answer_state,
       pack.evidence_answer_reason_code, pack.evidence_qualification_id, pack.evidence_binding_digest,
       pack.evidence_retrieval_mode, pack.evidence_permission_id, pack.evidence_permission_generation
FROM ct_context_packs AS pack
LEFT JOIN ar_context_delivery_results AS delivery
  ON delivery.run_id = pack.run_id AND delivery.context_pack_identity = pack.pack_identity;

DROP TRIGGER ct_context_evidence_answer_claims_exact_insert;
DROP TABLE ct_context_packs;
ALTER TABLE ct_context_packs_next RENAME TO ct_context_packs;

CREATE INDEX ar_run_created_idx
  ON ar_run_coordination_records (created_at_ms DESC, run_id DESC);
CREATE INDEX ar_run_agent_state_created_idx
  ON ar_run_coordination_records (agent_registration_id, state, created_at_ms DESC, run_id DESC);
CREATE INDEX ar_run_agent_created_idx
  ON ar_run_coordination_records (agent_registration_id, created_at_ms DESC, run_id DESC);
CREATE INDEX ar_run_state_created_idx
  ON ar_run_coordination_records (state, created_at_ms DESC, run_id DESC);
CREATE INDEX ar_context_exposure_run_attempt_idx
  ON ar_context_delivery_results (run_id, attempt_no);
CREATE INDEX ar_context_exposure_preparing_idx
  ON ar_context_delivery_results (run_id) WHERE status = 'PREPARING';
CREATE INDEX ar_run_open_observable_idx
  ON ar_run_coordination_records (agent_registration_id, run_id) WHERE state = 'OPEN' AND observability = 'OBSERVABLE';
CREATE INDEX ar_run_fact_links_run_created_idx
  ON ar_run_fact_links (run_id, created_at_ms, link_id);
CREATE INDEX ct_context_packs_run_idx ON ct_context_packs (run_id, created_at_ms, pack_id);
CREATE INDEX ct_context_packs_retention ON ct_context_packs (created_at_ms, pack_id);

CREATE TRIGGER ct_context_packs_live_evidence_answer
BEFORE INSERT ON ct_context_packs
WHEN NEW.evidence_answer_state = 'UNAVAILABLE_HISTORICAL' OR NOT (
  (NEW.evidence_answer_state = 'ANSWER'
    AND NEW.evidence_answer_reason_code IS NULL
    AND NEW.evidence_qualification_id IS NOT NULL
    AND NEW.evidence_binding_digest IS NOT NULL
    AND NEW.evidence_retrieval_mode IS NOT NULL
    AND NEW.evidence_permission_id IS NOT NULL
    AND NEW.evidence_permission_generation IS NOT NULL)
  OR
  (NEW.evidence_answer_state = 'ABSTAIN'
    AND NEW.evidence_answer_reason_code = 'INSUFFICIENT_EVIDENCE'
    AND NEW.evidence_qualification_id IS NOT NULL
    AND NEW.evidence_binding_digest IS NOT NULL
    AND NEW.evidence_retrieval_mode IS NOT NULL
    AND NEW.evidence_permission_id IS NOT NULL
    AND NEW.evidence_permission_generation IS NOT NULL)
  OR
  (NEW.evidence_answer_state = 'EVIDENCE_LIST_ONLY'
    AND NEW.evidence_answer_reason_code IS NOT NULL
    AND NEW.evidence_answer_reason_code <> 'INSUFFICIENT_EVIDENCE'
    AND NEW.evidence_qualification_id IS NULL
    AND NEW.evidence_binding_digest IS NULL
    AND NEW.evidence_retrieval_mode IS NULL
    AND NEW.evidence_permission_id IS NULL
    AND NEW.evidence_permission_generation IS NULL)
)
BEGIN
  SELECT RAISE(ABORT, 'invalid live Context Evidence Answer state');
END;

CREATE TRIGGER ct_context_packs_evidence_answer_immutable
BEFORE UPDATE OF evidence_answer_state, evidence_answer_reason_code,
  evidence_qualification_id, evidence_binding_digest, evidence_retrieval_mode,
  evidence_permission_id, evidence_permission_generation ON ct_context_packs
BEGIN
  SELECT RAISE(ABORT, 'Context Evidence Answer state is immutable');
END;

CREATE TRIGGER ct_context_packs_exact_evidence_qualification
BEFORE INSERT ON ct_context_packs
WHEN NEW.evidence_answer_state IN ('ANSWER', 'ABSTAIN') AND NOT EXISTS (
  SELECT 1 FROM ct_evidence_qa_qualifications AS qualification
  WHERE qualification.qualification_id = NEW.evidence_qualification_id
    AND qualification.binding_digest = NEW.evidence_binding_digest
    AND qualification.retrieval_mode = NEW.evidence_retrieval_mode
)
BEGIN
  SELECT RAISE(ABORT, 'Context Evidence Answer qualification does not match');
END;

CREATE TRIGGER ct_context_evidence_answer_claims_exact_insert
BEFORE INSERT ON ct_context_evidence_answer_claims
WHEN NOT EXISTS (
  SELECT 1 FROM ct_context_packs AS pack
  WHERE pack.pack_id = NEW.pack_id AND pack.evidence_answer_state = 'ANSWER'
)
BEGIN
  SELECT RAISE(ABORT, 'Evidence Answer claims require an ANSWER pack');
END;

UPDATE sl_schema_metadata SET schema_version = 34
WHERE metadata_id = 1 AND schema_version = 33;
