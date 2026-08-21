import { EVIDENCE_READ_MAX_SPANS, type EvidenceBundle, type EvidenceReadRequest, type EvidenceSpanView } from './source-evidence-contract.js';

type ExactEvidencePurpose = Extract<EvidenceReadRequest, { readonly mode: 'EXACT_SPANS' }>['purpose'];

/** The one bounded transport helper for exact SourceEvidence reads. Eligibility
 * and identity validation remain with the calling domain stage. */
export function readExactEvidenceSpans(
  sourceEvidence: { read(request: EvidenceReadRequest): EvidenceBundle },
  purpose: ExactEvidencePurpose,
  evidenceSpanIds: readonly string[],
): readonly EvidenceSpanView[] {
  const spans: EvidenceSpanView[] = [];
  for (let offset = 0; offset < evidenceSpanIds.length; offset += EVIDENCE_READ_MAX_SPANS) {
    spans.push(
      ...sourceEvidence.read({
        mode: 'EXACT_SPANS',
        purpose,
        evidenceSpanIds: evidenceSpanIds.slice(offset, offset + EVIDENCE_READ_MAX_SPANS),
      }).spans,
    );
  }
  return spans;
}
