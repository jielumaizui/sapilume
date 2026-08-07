-- Incremental Hive reflow probes coordinates held by unaffected components.
-- This forward-only index keeps that conflict check bounded to one Project
-- instead of scanning the entire materialized graph for every candidate cell.
CREATE INDEX app_cognition_hive_cells_project_coordinate
  ON app_cognition_hive_cells (project_id, axial_q, axial_r);
