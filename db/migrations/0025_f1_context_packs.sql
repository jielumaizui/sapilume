-- F1-08: Context-owned, frozen packs for one open Codex turn.
--
-- Pack text is a bounded rendering of already-admitted Cognition, never a
-- copy of the transient task prompt. The decision rows are a user-explainable
-- record of the deterministic evaluator, not a second Cognition truth.

CREATE TEMP TABLE migration_0025_predecessor_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0025_predecessor_guard (valid)
SELECT CASE WHEN
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cg_semantic_relations')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ar_context_delivery_results')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'ct_context_packs')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'ct_context_pack_items')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'ct_context_decisions')
  AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'ct_projection_work_receipts')
  THEN 1 ELSE 0 END;

DROP TABLE migration_0025_predecessor_guard;

-- F1-08 adds the real per-run Context keys. Keep existing revision receipts
-- while extending the typed apply-mode vocabulary forward-only.
DROP INDEX app_configuration_revisions_key;
ALTER TABLE app_configuration_revisions RENAME TO app_configuration_revisions_legacy_0025;

CREATE TABLE app_configuration_revisions (
  revision_id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  value_json TEXT,
  expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
  applied_revision INTEGER NOT NULL CHECK (applied_revision >= 0),
  apply_mode TEXT NOT NULL
    CHECK (apply_mode IN ('HOT', 'NEXT_RUN', 'NEXT_OPERATION', 'REBUILD_REQUIRED', 'RESTART_REQUIRED')),
  result TEXT NOT NULL CHECK (result IN ('applied', 'rejected')),
  created_at_ms INTEGER NOT NULL
);

INSERT INTO app_configuration_revisions (
  revision_id, key, value_json, expected_revision, applied_revision,
  apply_mode, result, created_at_ms
)
SELECT revision_id, key, value_json, expected_revision, applied_revision,
       apply_mode, result, created_at_ms
FROM app_configuration_revisions_legacy_0025;

DROP TABLE app_configuration_revisions_legacy_0025;
CREATE INDEX app_configuration_revisions_key
  ON app_configuration_revisions (key, created_at_ms);

CREATE TABLE ct_context_packs (
  pack_id TEXT PRIMARY KEY,
  pack_identity TEXT NOT NULL UNIQUE,
  request_identity TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  agent_registration_id TEXT NOT NULL,
  connector_installation_id TEXT NOT NULL,
  agent_session_generation INTEGER NOT NULL CHECK (agent_session_generation >= 1),
  native_session_id TEXT NOT NULL,
  native_turn_id TEXT NOT NULL,
  context_permission_generation INTEGER NOT NULL CHECK (context_permission_generation >= 1),
  deletion_generation_observed INTEGER NOT NULL CHECK (deletion_generation_observed >= 0),
  cognition_watermark TEXT NOT NULL,
  renderer_version TEXT NOT NULL,
  rendered_content TEXT NOT NULL,
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  created_at_ms INTEGER NOT NULL,
  invalidated_at_ms INTEGER,
  invalidation_reason TEXT,
  CHECK ((invalidated_at_ms IS NULL) = (invalidation_reason IS NULL))
);

CREATE INDEX ct_context_packs_open_turn
  ON ct_context_packs (run_id, native_turn_id, invalidated_at_ms);

CREATE TABLE ct_context_pack_items (
  pack_id TEXT NOT NULL REFERENCES ct_context_packs (pack_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  cognition_id TEXT NOT NULL,
  cognitive_revision_id TEXT NOT NULL,
  type TEXT NOT NULL,
  effective_scope TEXT NOT NULL,
  statement TEXT NOT NULL,
  allowed_influence_json TEXT NOT NULL,
  source_ids_json TEXT NOT NULL,
  inclusion_codes_json TEXT NOT NULL,
  PRIMARY KEY (pack_id, ordinal),
  UNIQUE (pack_id, cognitive_revision_id)
);

CREATE INDEX ct_context_pack_items_revision
  ON ct_context_pack_items (cognitive_revision_id);

CREATE TABLE ct_context_decisions (
  decision_id TEXT PRIMARY KEY,
  pack_id TEXT NOT NULL REFERENCES ct_context_packs (pack_id) ON DELETE CASCADE,
  cognitive_revision_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('INCLUDED', 'EXCLUDED')),
  reason_codes_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX ct_context_decisions_pack ON ct_context_decisions (pack_id, outcome);

-- F0 permitted the now-removed EMPTY_NO_CONSUMER outcome. Keep historical
-- rows readable but prohibit new writes and require a frozen identity for a
-- real (including empty) Context delivery.
DROP TRIGGER ar_context_delivery_state_contract_insert;
DROP TRIGGER ar_context_delivery_state_contract_update;

CREATE TRIGGER ar_context_delivery_state_contract_insert
BEFORE INSERT ON ar_context_delivery_results
WHEN NEW.outcome = 'EMPTY_NO_CONSUMER'
  OR (NEW.outcome IN ('DELIVERED', 'TRUNCATED', 'DELIVERED_EMPTY'))
     != (NEW.context_pack_identity IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'invalid ContextDelivery result state');
END;

CREATE TRIGGER ar_context_delivery_state_contract_update
BEFORE UPDATE OF outcome, context_pack_identity ON ar_context_delivery_results
WHEN NEW.outcome = 'EMPTY_NO_CONSUMER'
  OR (NEW.outcome IN ('DELIVERED', 'TRUNCATED', 'DELIVERED_EMPTY'))
     != (NEW.context_pack_identity IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'invalid ContextDelivery result state');
END;

-- Context-owned retention/rebuild work only. It intentionally holds neither
-- prompt text nor another lifecycle/job state machine.
CREATE TABLE ct_projection_work_receipts (
  receipt_id TEXT PRIMARY KEY,
  receipt_kind TEXT NOT NULL CHECK (receipt_kind IN ('RETENTION_SWEEP', 'INVALIDATION')),
  pack_id TEXT REFERENCES ct_context_packs (pack_id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'done')),
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER
);

CREATE TABLE migration_0025_integrity_guard (
  valid INTEGER NOT NULL CHECK (valid = 1)
);

INSERT INTO migration_0025_integrity_guard (valid)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN 1 ELSE 0 END;

DROP TABLE migration_0025_integrity_guard;
