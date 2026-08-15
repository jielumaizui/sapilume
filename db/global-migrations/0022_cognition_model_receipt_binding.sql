-- P2-03E: one operation round has one immutable model receipt, and every
-- interpretation belongs to that exact successful receipt.  The guard makes
-- a preexisting foreign/replayed row fail the forward migration instead of
-- legitimizing it behind a new index or trigger.

CREATE TABLE sl_migration_0022_guard (
  violation_count INTEGER NOT NULL CHECK (violation_count = 0)
);
INSERT INTO sl_migration_0022_guard (violation_count)
SELECT
  (SELECT COUNT(*) FROM (
    SELECT operation_id, round_no
    FROM cg_model_calls
    GROUP BY operation_id, round_no
    HAVING COUNT(*) > 1
  ))
  + (SELECT COUNT(*)
     FROM cg_model_calls AS call
     LEFT JOIN cg_operations AS operation
       ON operation.operation_id = call.operation_id
     WHERE operation.operation_id IS NULL OR operation.operation_kind <> call.call_kind)
  + (SELECT COUNT(*)
     FROM cg_interpretations AS interpretation
     LEFT JOIN cg_model_calls AS call
       ON call.model_call_id = interpretation.model_call_id
     WHERE call.model_call_id IS NULL
        OR call.operation_id <> interpretation.operation_id
        OR call.round_no <> interpretation.round_no
        OR call.status <> 'SUCCEEDED');
DROP TABLE sl_migration_0022_guard;

CREATE UNIQUE INDEX cg_model_calls_operation_round
  ON cg_model_calls (operation_id, round_no);

CREATE TRIGGER cg_model_calls_receipt_binding_insert
BEFORE INSERT ON cg_model_calls
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM cg_operations AS operation
    WHERE operation.operation_id = NEW.operation_id
      AND operation.operation_kind = NEW.call_kind
  ) THEN RAISE(ABORT, 'model call operation binding is invalid') END;
END;

CREATE TRIGGER cg_model_calls_receipt_identity_immutable
BEFORE UPDATE OF model_call_id, operation_id, round_no, status, call_kind ON cg_model_calls
BEGIN
  SELECT RAISE(ABORT, 'model call receipt identity is immutable');
END;

CREATE TRIGGER cg_interpretations_model_receipt_binding_insert
BEFORE INSERT ON cg_interpretations
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM cg_model_calls AS call
    WHERE call.model_call_id = NEW.model_call_id
      AND call.operation_id = NEW.operation_id
      AND call.round_no = NEW.round_no
      AND call.status = 'SUCCEEDED'
  ) THEN RAISE(ABORT, 'interpretation model receipt binding is invalid') END;
END;

CREATE TRIGGER cg_interpretations_model_receipt_identity_immutable
BEFORE UPDATE OF interpretation_id, operation_id, model_call_id, round_no ON cg_interpretations
BEGIN
  SELECT RAISE(ABORT, 'interpretation model receipt identity is immutable');
END;

UPDATE sl_schema_metadata
SET schema_version = 22
WHERE metadata_id = 1 AND schema_version = 21;
