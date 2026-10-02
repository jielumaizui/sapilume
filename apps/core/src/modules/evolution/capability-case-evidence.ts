import { z } from 'zod';
import { canonicalJson } from '../../support/canonical-json.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import { ProblemSourceRefSchema } from '../cognition/problem-thread.js';
import { ChangeAnalysisOracleSchema } from './change-analysis-cases.js';

const refsSchema = z.array(ProblemSourceRefSchema).max(64);
export function capabilityCaseSourceIds(inputRefsJson: string, lineageRefsJson: string): readonly string[] {
  return [...new Set([...refsSchema.parse(JSON.parse(inputRefsJson)), ...refsSchema.parse(JSON.parse(lineageRefsJson))].map((ref) => ref.sourceId))];
}
function exact(sourceEvidence: SourceEvidence, userId: string, refs: readonly z.infer<typeof ProblemSourceRefSchema>[], cutAtMs: number) {
  if (!Number.isSafeInteger(cutAtMs) || cutAtMs < 0) throw new Error('CAPABILITY_CASE_INPUT_UNAVAILABLE');
  if (refs.length === 0) return [];
  const spans = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: refs.map((ref) => ref.evidenceSpanId) }).spans;
  const byId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
  let bytes = 0;
  return refs.map((ref) => {
    const span = byId.get(ref.evidenceSpanId),
      source = sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
    if (
      span?.sourceId !== ref.sourceId ||
      span.sourceRevisionId !== ref.sourceRevisionId ||
      !span.eligibleForCognition ||
      span.receivedAtMs > cutAtMs ||
      source?.userId !== userId ||
      source.lifecycleState !== 'ACTIVE' ||
      !sourceEvidence.isSourceRevisionAvailable(ref.sourceId, ref.sourceRevisionId)
    )
      throw new Error('CAPABILITY_CASE_INPUT_UNAVAILABLE');
    bytes += Buffer.byteLength(span.quote);
    if (bytes > 1024 * 1024) throw new Error('CAPABILITY_CASE_INPUT_UNAVAILABLE');
    return span;
  });
}

/** The protected EV case stores references; SE remains the sole owner of real input text. */
export function readCapabilityCaseInput(
  sourceEvidence: SourceEvidence,
  userId: string,
  inputRefsJson: string,
  lineageRefsJson: string,
  cutAtMs: number,
): string {
  let refs: z.infer<typeof refsSchema>, lineage: z.infer<typeof refsSchema>;
  try {
    refs = refsSchema.min(1).max(20).parse(JSON.parse(inputRefsJson));
    lineage = refsSchema.parse(JSON.parse(lineageRefsJson));
  } catch {
    throw new Error('CAPABILITY_CASE_INPUT_UNAVAILABLE');
  }
  const declared = new Set([...refs, ...lineage].map((ref) => canonicalJson(ref)));
  for (const ref of refs)
    for (const ancestor of sourceEvidence.capabilityOutputInputRefs(ref.sourceId))
      if (!declared.has(canonicalJson(ancestor))) throw new Error('CAPABILITY_CASE_INPUT_UNAVAILABLE');
  exact(sourceEvidence, userId, lineage, cutAtMs);
  const spans = exact(sourceEvidence, userId, refs, cutAtMs);
  return canonicalJson({ evidence: spans.map((span, index) => ({ alias: `e${index}`, role: span.role, quote: span.quote })) });
}

/** Only EV's scorer/training-feedback reader can resolve an independent USER label. */
export function readCapabilityCaseLabel(sourceEvidence: SourceEvidence, userId: string, labelRefJson: string, frozenAtMs: number): string | null {
  try {
    const ref = ProblemSourceRefSchema.parse(JSON.parse(labelRefJson));
    const label = exact(sourceEvidence, userId, [ref], frozenAtMs)[0]!;
    if (label.role !== 'USER' || Buffer.byteLength(label.quote) > 16384) return null;
    return canonicalJson(ChangeAnalysisOracleSchema.parse(JSON.parse(label.quote)));
  } catch {
    return null;
  }
}
