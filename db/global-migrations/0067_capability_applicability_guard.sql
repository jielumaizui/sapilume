-- SAPILUME_MIGRATION_REQUIRES_FOREIGN_KEYS_OFF
PRAGMA legacy_alter_table = ON;

-- Preserve the original 264KiB manifest capacity plus the bounded 32KiB guard increment.
-- Historical bytes, digests, lineage and immutable update rules are unchanged.
ALTER TABLE ev_capability_bodies RENAME TO ev_capability_bodies_v66;
CREATE TABLE ev_capability_bodies (
  candidate_id TEXT PRIMARY KEY REFERENCES ev_candidates (candidate_id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  revision_id TEXT NOT NULL UNIQUE,
  parent_revision_id TEXT REFERENCES ev_capability_bodies (revision_id),
  role TEXT NOT NULL CHECK (role IN ('TASK_METHOD', 'LEARNING_METHOD')),
  manifest_json TEXT CHECK (manifest_json IS NULL OR (json_valid(manifest_json) AND length(CAST(manifest_json AS BLOB)) <= 303104)),
  manifest_digest TEXT NOT NULL CHECK (length(manifest_digest) = 64),
  content_state TEXT NOT NULL CHECK (content_state IN ('AVAILABLE','CLEARED')),
  created_at_ms INTEGER NOT NULL,
  CHECK ((content_state = 'AVAILABLE') = (manifest_json IS NOT NULL))
);
INSERT INTO ev_capability_bodies (candidate_id, capability_id, revision_id, parent_revision_id, role, manifest_json, manifest_digest, content_state, created_at_ms) SELECT candidate_id, capability_id, revision_id, parent_revision_id, role, manifest_json, manifest_digest, content_state, created_at_ms FROM ev_capability_bodies_v66;
DROP TABLE ev_capability_bodies_v66;
CREATE TRIGGER ev_capability_bodies_identity_immutable BEFORE UPDATE OF candidate_id, capability_id, revision_id, parent_revision_id, role, manifest_digest, created_at_ms ON ev_capability_bodies
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_REVISION_IMMUTABLE'); END;
CREATE TRIGGER ev_capability_bodies_content_immutable BEFORE UPDATE OF manifest_json, content_state ON ev_capability_bodies
WHEN NOT (OLD.content_state = 'AVAILABLE' AND NEW.content_state = 'CLEARED' AND NEW.manifest_json IS NULL)
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_REVISION_IMMUTABLE'); END;

-- Guard reservations share the existing Action step; old BODY history is unchanged.
ALTER TABLE ac_execution_steps ADD COLUMN guard_generation INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(guard_generation) = 'integer' AND guard_generation BETWEEN 0 AND 9007199254740991);
ALTER TABLE ac_execution_steps ADD COLUMN guard_context_digest TEXT
  CHECK (guard_context_digest IS NULL OR (length(guard_context_digest) = 64 AND guard_context_digest NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE ac_execution_steps ADD COLUMN guard_reservation_token TEXT
  CHECK (guard_reservation_token IS NULL OR (length(guard_reservation_token) = 36 AND guard_reservation_token NOT GLOB '*[^0-9a-f-]*'));
ALTER TABLE ac_execution_steps ADD COLUMN guard_reserved_compute_ms INTEGER
  CHECK (guard_reserved_compute_ms IS NULL OR (typeof(guard_reserved_compute_ms) = 'integer' AND guard_reserved_compute_ms BETWEEN 1 AND 10000));
ALTER TABLE ac_execution_steps ADD COLUMN guard_budget_day TEXT
  CHECK (guard_budget_day IS NULL OR (length(guard_budget_day) = 10 AND date(guard_budget_day) IS NOT NULL AND date(guard_budget_day) = guard_budget_day));
ALTER TABLE ac_execution_steps ADD COLUMN guard_charged_compute_ms INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(guard_charged_compute_ms) = 'integer' AND guard_charged_compute_ms BETWEEN 0 AND 9007199254740991);
ALTER TABLE ac_execution_steps ADD COLUMN guard_receipt_json TEXT
  CHECK ((guard_receipt_json IS NULL OR (json_valid(guard_receipt_json) AND json_type(guard_receipt_json) = 'object'
      AND length(CAST(guard_receipt_json AS BLOB)) <= 4096))
    AND ((guard_reservation_token IS NULL) = (guard_reserved_compute_ms IS NULL))
    AND (guard_reservation_token IS NULL OR (guard_context_digest IS NOT NULL AND guard_budget_day IS NOT NULL
      AND guard_generation > 0 AND guard_receipt_json IS NOT NULL)));

CREATE INDEX ac_execution_steps_guard_pending ON ac_execution_steps (execution_id, node_id, attempt_no)
  WHERE guard_reservation_token IS NOT NULL;

PRAGMA legacy_alter_table = OFF;
UPDATE sl_schema_metadata SET schema_version = 67 WHERE metadata_id = 1;
