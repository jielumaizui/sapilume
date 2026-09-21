-- P5-03: device-local Context judgment receipt, controlled renderer fact, and
-- UserControl intervention reservation. No duplicate standard body is stored.
CREATE TABLE uc_p5_intervention_reservations (
  reservation_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES uc_users (user_id),
  session_key TEXT NOT NULL CHECK (length(session_key) = 64 AND session_key NOT GLOB '*[^0-9a-f]*'),
  pack_id TEXT NOT NULL UNIQUE,
  block_id TEXT NOT NULL CHECK (length(block_id) = 64 AND block_id NOT GLOB '*[^0-9a-f]*'),
  target TEXT NOT NULL CHECK (target = 'DECISION_SUPPORT_DELIVERY_V1'),
  reserved_at_ms INTEGER NOT NULL
);
CREATE INDEX uc_p5_interventions_window ON uc_p5_intervention_reservations (user_id, reserved_at_ms DESC);

CREATE TABLE ct_p5_decision_frames (
  pack_id TEXT PRIMARY KEY REFERENCES ct_context_packs (pack_id) ON DELETE CASCADE,
  receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json) AND json_type(receipt_json) = 'object' AND length(CAST(receipt_json AS BLOB)) <= 32768),
  block_id TEXT CHECK (block_id IS NULL OR (length(block_id) = 64 AND block_id NOT GLOB '*[^0-9a-f]*')),
  block_start INTEGER CHECK (block_start IS NULL OR block_start >= 0),
  block_length INTEGER CHECK (block_length IS NULL OR block_length > 0),
  CHECK ((block_id IS NULL AND block_start IS NULL AND block_length IS NULL)
      OR (block_id IS NOT NULL AND block_start IS NOT NULL AND block_length IS NOT NULL))
);

CREATE TABLE ct_p5_render_receipts (
  pack_id TEXT PRIMARY KEY REFERENCES ct_p5_decision_frames (pack_id) ON DELETE CASCADE,
  block_id TEXT NOT NULL,
  surface_subject TEXT NOT NULL CHECK (surface_subject = 'RUN_INSPECTOR'),
  renderer_generation INTEGER NOT NULL CHECK (renderer_generation >= 1),
  rendered_at_ms INTEGER NOT NULL,
  FOREIGN KEY (pack_id, block_id) REFERENCES ct_p5_decision_frames (pack_id, block_id)
);
CREATE UNIQUE INDEX ct_p5_frame_block_identity ON ct_p5_decision_frames (pack_id, block_id);

UPDATE sl_schema_metadata SET schema_version = 45
WHERE metadata_id = 1 AND schema_version = 44;
