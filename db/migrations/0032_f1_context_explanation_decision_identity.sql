-- A bounded Context decision retains the opaque Cognition identity so the
-- browser can explain one frozen candidate without recovering task text.
ALTER TABLE ct_context_decisions
  ADD COLUMN cognition_id TEXT NULL;

CREATE INDEX ct_context_decisions_pack_cognition
  ON ct_context_decisions (pack_id, cognition_id)
  WHERE cognition_id IS NOT NULL;
