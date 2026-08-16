-- P2-04D: bind the actual vector execution and persist only content-free,
-- conditional Evidence Answer qualification facts. No benchmark or user
-- content is stored here.

ALTER TABLE ct_context_retrieval_traces
ADD COLUMN vector_receipt_json TEXT CHECK (
  vector_receipt_json IS NULL OR json_valid(vector_receipt_json)
);

DROP TRIGGER ct_context_retrieval_traces_live_insert;

CREATE TRIGGER ct_context_retrieval_traces_live_insert
BEFORE INSERT ON ct_context_retrieval_traces
WHEN NEW.eligibility_digest IS NULL
  OR NEW.deletion_generation IS NULL
  OR NEW.rejection_counts_json IS NULL
  OR NEW.lexical_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.vector_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.relation_state = 'UNAVAILABLE_HISTORICAL'
  OR NEW.rerank_state = 'UNAVAILABLE_HISTORICAL'
  OR (NEW.vector_state = 'USED') <> (NEW.vector_receipt_json IS NOT NULL)
  OR (NEW.rerank_state = 'USED') <> (NEW.rerank_receipt_json IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'live retrieval snapshot and execution receipts must match their states');
END;

ALTER TABLE ct_context_packs
ADD COLUMN evidence_answer_state TEXT NOT NULL DEFAULT 'UNAVAILABLE_HISTORICAL'
CHECK (evidence_answer_state IN (
  'ANSWER', 'ABSTAIN', 'EVIDENCE_LIST_ONLY', 'UNAVAILABLE_HISTORICAL'
));

ALTER TABLE ct_context_packs
ADD COLUMN evidence_answer_reason_code TEXT CHECK (
  evidence_answer_reason_code IS NULL OR evidence_answer_reason_code IN (
    'INSUFFICIENT_EVIDENCE', 'NO_EVIDENCE', 'QUESTION_UNAVAILABLE',
    'PROFILE_UNAVAILABLE', 'PERMISSION_REQUIRED', 'QUALIFICATION_REQUIRED',
    'QUALIFICATION_EXPIRED', 'OWNER_STALE', 'OUTPUT_BUDGET', 'MODEL_FAILURE'
  )
);

ALTER TABLE ct_context_packs ADD COLUMN evidence_qualification_id TEXT;
ALTER TABLE ct_context_packs ADD COLUMN evidence_binding_digest TEXT CHECK (
  evidence_binding_digest IS NULL OR (
    length(evidence_binding_digest) = 64 AND evidence_binding_digest NOT GLOB '*[^0-9a-f]*'
  )
);
ALTER TABLE ct_context_packs ADD COLUMN evidence_retrieval_mode TEXT CHECK (
  evidence_retrieval_mode IS NULL OR (
    evidence_retrieval_mode GLOB 'L[01]V[01]N[01]R[01]' AND length(evidence_retrieval_mode) = 8
  )
);
ALTER TABLE ct_context_packs ADD COLUMN evidence_permission_id TEXT;
ALTER TABLE ct_context_packs ADD COLUMN evidence_permission_generation INTEGER CHECK (
  evidence_permission_generation IS NULL OR evidence_permission_generation >= 1
);

CREATE TABLE ct_context_evidence_answer_claims (
  pack_id TEXT NOT NULL REFERENCES ct_context_packs(pack_id) ON DELETE CASCADE,
  claim_ordinal INTEGER NOT NULL CHECK (claim_ordinal BETWEEN 0 AND 7),
  claim_text TEXT NOT NULL CHECK (length(trim(claim_text)) BETWEEN 1 AND 1000),
  PRIMARY KEY (pack_id, claim_ordinal)
);

CREATE TABLE ct_context_evidence_answer_citations (
  pack_id TEXT NOT NULL,
  claim_ordinal INTEGER NOT NULL,
  citation_ordinal INTEGER NOT NULL CHECK (citation_ordinal BETWEEN 0 AND 15),
  evidence_span_id TEXT NOT NULL REFERENCES se_evidence_spans(evidence_span_id),
  PRIMARY KEY (pack_id, claim_ordinal, citation_ordinal),
  UNIQUE (pack_id, claim_ordinal, evidence_span_id),
  FOREIGN KEY (pack_id, claim_ordinal)
    REFERENCES ct_context_evidence_answer_claims(pack_id, claim_ordinal) ON DELETE CASCADE
);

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

CREATE TRIGGER ct_context_evidence_answer_claims_exact_insert
BEFORE INSERT ON ct_context_evidence_answer_claims
WHEN NOT EXISTS (
  SELECT 1 FROM ct_context_packs AS pack
  WHERE pack.pack_id = NEW.pack_id AND pack.evidence_answer_state = 'ANSWER'
)
BEGIN
  SELECT RAISE(ABORT, 'Evidence Answer claims require an ANSWER pack');
END;

CREATE TRIGGER ct_context_evidence_answer_citations_exact_insert
BEFORE INSERT ON ct_context_evidence_answer_citations
WHEN NOT EXISTS (
  SELECT 1 FROM ct_context_pack_evidence_spans AS evidence
  WHERE evidence.pack_id = NEW.pack_id AND evidence.evidence_span_id = NEW.evidence_span_id
)
BEGIN
  SELECT RAISE(ABORT, 'Evidence Answer citation was not packaged in the same Context pack');
END;

CREATE TRIGGER ct_context_evidence_answer_claims_immutable
BEFORE UPDATE ON ct_context_evidence_answer_claims
BEGIN
  SELECT RAISE(ABORT, 'Evidence Answer claims are immutable');
END;

CREATE TRIGGER ct_context_evidence_answer_citations_immutable
BEFORE UPDATE ON ct_context_evidence_answer_citations
BEGIN
  SELECT RAISE(ABORT, 'Evidence Answer citations are immutable');
END;

CREATE TRIGGER ct_context_packs_evidence_answer_immutable
BEFORE UPDATE OF evidence_answer_state, evidence_answer_reason_code,
  evidence_qualification_id, evidence_binding_digest, evidence_retrieval_mode,
  evidence_permission_id, evidence_permission_generation ON ct_context_packs
BEGIN
  SELECT RAISE(ABORT, 'Context Evidence Answer state is immutable');
END;

CREATE TABLE ct_evidence_qa_qualifications (
  qualification_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  qualification_id TEXT NOT NULL UNIQUE,
  binding_digest TEXT NOT NULL CHECK (
    length(binding_digest) = 64 AND binding_digest NOT GLOB '*[^0-9a-f]*'
  ),
  retrieval_mode TEXT NOT NULL CHECK (
    retrieval_mode GLOB 'L[01]V[01]N[01]R[01]' AND length(retrieval_mode) = 8
  ),
  profile_id TEXT NOT NULL REFERENCES uc_cognition_model_profiles(profile_id),
  profile_generation INTEGER NOT NULL CHECK (profile_generation >= 1),
  model_id TEXT NOT NULL,
  model_identity_kind TEXT NOT NULL CHECK (
    model_identity_kind IN ('IMMUTABLE_REVISION', 'MUTABLE_ALIAS')
  ),
  provider_fingerprint TEXT,
  benchmark_version TEXT NOT NULL,
  benchmark_digest TEXT NOT NULL CHECK (
    length(benchmark_digest) = 64 AND benchmark_digest NOT GLOB '*[^0-9a-f]*'
  ),
  benchmark_threshold_permille INTEGER NOT NULL CHECK (
    benchmark_threshold_permille BETWEEN 1 AND 1000
  ),
  benchmark_case_count INTEGER NOT NULL CHECK (benchmark_case_count >= 1),
  benchmark_passed_count INTEGER NOT NULL CHECK (
    benchmark_passed_count BETWEEN 0 AND benchmark_case_count
    AND benchmark_passed_count * 1000 >= benchmark_case_count * benchmark_threshold_permille
  ),
  qualified_at_ms INTEGER NOT NULL CHECK (qualified_at_ms >= 0),
  expires_at_ms INTEGER CHECK (expires_at_ms IS NULL OR expires_at_ms > qualified_at_ms),
  CHECK (
    (model_identity_kind = 'IMMUTABLE_REVISION' AND expires_at_ms IS NULL)
    OR
    (model_identity_kind = 'MUTABLE_ALIAS' AND provider_fingerprint IS NOT NULL AND expires_at_ms IS NOT NULL)
  )
);

CREATE INDEX ct_evidence_qa_qualifications_current
  ON ct_evidence_qa_qualifications (binding_digest, retrieval_mode, qualification_sequence DESC);

CREATE TRIGGER ct_evidence_qa_qualifications_exact_profile
BEFORE INSERT ON ct_evidence_qa_qualifications
WHEN NOT EXISTS (
  SELECT 1 FROM uc_cognition_model_profiles AS profile
  WHERE profile.profile_id = NEW.profile_id
    AND profile.model_role = 'LLM'
    AND profile.state = 'active'
    AND profile.generation = NEW.profile_generation
    AND profile.model_id = NEW.model_id
)
BEGIN
  SELECT RAISE(ABORT, 'Evidence QA qualification profile is not current');
END;

CREATE TRIGGER ct_evidence_qa_qualifications_immutable
BEFORE UPDATE ON ct_evidence_qa_qualifications
BEGIN
  SELECT RAISE(ABORT, 'Evidence QA qualification receipts are immutable');
END;

CREATE TRIGGER ct_evidence_qa_qualifications_delete_immutable
BEFORE DELETE ON ct_evidence_qa_qualifications
BEGIN
  SELECT RAISE(ABORT, 'Evidence QA qualification receipts are immutable');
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

UPDATE sl_schema_metadata
SET schema_version = 26
WHERE metadata_id = 1 AND schema_version = 25;
