import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { DeliveredDecisionSituation } from './judgment-evidence-delivery.js';

export type JudgmentEvidenceCoverage = 'COVERED' | 'PARTIAL' | 'UNKNOWN';

const Digest = z.string().regex(/^[a-f0-9]{64}$/u);
const CheckpointOrdinal = z.union([z.literal(3), z.literal(6), z.literal(9)]);
export const JudgmentEvidenceSummarySchema = z
  .object({
    version: z.literal(1),
    revisionId: z.string().min(1),
    ordinal: CheckpointOrdinal,
    inputRefsDigest: Digest,
    situationFactRefs: z.array(z.string().min(1)),
    requirementRefs: z.array(z.string().min(1)),
    evidenceSpanIds: z.array(z.string().min(1)),
    challengeRefs: z.array(z.string().min(1)),
    failureRefs: z.array(z.string().min(1)),
    coverageBitmap: z.array(z.enum(['COVERED', 'PARTIAL', 'UNKNOWN'])),
    positiveCount: z.number().int().nonnegative(),
    negativeCount: z.number().int().nonnegative(),
    unknownCount: z.number().int().nonnegative(),
    canonicalDigest: Digest,
  })
  .strict();

export interface JudgmentEvidenceSummaryInput {
  readonly revisionId: string;
  readonly ordinal: 3 | 6 | 9;
  readonly standardPayloadDigest: string;
  readonly situations: readonly DeliveredDecisionSituation[];
  readonly requirements: readonly {
    ordinal: number;
    gapId: string | null;
    gapGeneration: number | null;
    gapState: 'OPEN' | 'PARTIALLY_ADDRESSED' | 'ADDRESSED' | 'INVALIDATED' | null;
    sourceCutDigest: string | null;
  }[];
  readonly evidenceSpanIds: readonly string[];
  readonly signals: readonly { signalId: string; kind: string }[];
  readonly failureRefs: readonly string[];
}

export interface JudgmentEvidenceSummary {
  readonly version: 1;
  readonly revisionId: string;
  readonly ordinal: 3 | 6 | 9;
  readonly inputRefsDigest: string;
  readonly situationFactRefs: readonly string[];
  readonly requirementRefs: readonly string[];
  readonly evidenceSpanIds: readonly string[];
  readonly challengeRefs: readonly string[];
  readonly failureRefs: readonly string[];
  readonly coverageBitmap: readonly JudgmentEvidenceCoverage[];
  readonly positiveCount: number;
  readonly negativeCount: number;
  readonly unknownCount: number;
  readonly canonicalDigest: string;
}

const positiveKinds = new Set(['AFFIRMS_STANDARD', 'REPORTS_USEFUL']);
const negativeKinds = new Set(['REJECTS_STANDARD', 'NARROWS_APPLICABILITY', 'PROVIDES_COUNTEREXAMPLE', 'REPORTS_NOT_RELEVANT']);

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJsonScj1(value), 'utf8').digest('hex');
}

export function readJudgmentEvidenceSummary(json: string, canonicalDigest: string): JudgmentEvidenceSummary {
  const summary = JudgmentEvidenceSummarySchema.parse(JSON.parse(json));
  const { canonicalDigest: storedDigest, ...payload } = summary;
  if (storedDigest !== canonicalDigest || digest(payload) !== canonicalDigest) throw new Error('JUDGMENT_EVIDENCE_SUMMARY_CORRUPT');
  return summary;
}

/** A checkpoint folds current canonical refs, never a predecessor's prose. */
export function foldJudgmentEvidenceSummary(input: JudgmentEvidenceSummaryInput): JudgmentEvidenceSummary {
  if (input.situations.length < input.ordinal || input.requirements.length === 0) throw new Error('JUDGMENT_EVIDENCE_SUMMARY_INPUT_INVALID');
  const situations = input.situations.slice(0, input.ordinal);
  const requirements = [...input.requirements].sort((a, b) => a.ordinal - b.ordinal);
  const signals = [...input.signals].sort((a, b) => a.signalId.localeCompare(b.signalId));
  const source = {
    version: 1 as const,
    revisionId: input.revisionId,
    ordinal: input.ordinal,
    standardPayloadDigest: input.standardPayloadDigest,
    situations: situations.map((item) => ({ key: item.situationEvidenceKey, refs: [...item.ownerFactRefs].sort() })),
    requirements,
    evidenceSpanIds: [...new Set(input.evidenceSpanIds)].sort(),
    signals,
    failureRefs: [...new Set(input.failureRefs)].sort(),
  };
  const payload = {
    version: 1 as const,
    revisionId: input.revisionId,
    ordinal: input.ordinal,
    inputRefsDigest: digest(source),
    situationFactRefs: [...new Set(situations.flatMap((item) => item.ownerFactRefs))].sort(),
    requirementRefs: requirements.map((item) => `${input.revisionId}:${item.ordinal}:${item.gapId ?? 'NO_GAP'}:${item.gapGeneration ?? 0}`),
    evidenceSpanIds: source.evidenceSpanIds,
    challengeRefs: signals.map((item) => item.signalId),
    failureRefs: source.failureRefs,
    coverageBitmap: requirements.map(
      (item): JudgmentEvidenceCoverage => (item.gapState === 'ADDRESSED' ? 'COVERED' : item.gapState === 'PARTIALLY_ADDRESSED' ? 'PARTIAL' : 'UNKNOWN'),
    ),
    positiveCount: signals.filter((item) => positiveKinds.has(item.kind)).length,
    negativeCount: signals.filter((item) => negativeKinds.has(item.kind)).length,
    unknownCount: signals.filter((item) => !positiveKinds.has(item.kind) && !negativeKinds.has(item.kind)).length,
  };
  return { ...payload, canonicalDigest: digest(payload) };
}
