-- GapMarker projection is at-least-once at the filesystem boundary. These
-- ordinary application receipts make the database projection exactly once
-- across a crash after commit but before the claimed file is removed.

CREATE TABLE app_gap_marker_projection_receipts (
  marker_id TEXT PRIMARY KEY,
  projected_at_ms INTEGER NOT NULL
);
