export class CognitionExternalEvidencePlanConflict extends Error {
  readonly code = 'EXTERNAL_EVIDENCE_PLAN_CONFLICT';

  constructor() {
    super('EXTERNAL_EVIDENCE_PLAN_CONFLICT');
  }
}
