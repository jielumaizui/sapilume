import { z } from 'zod';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { ProblemSourceRefSchema } from '../cognition/problem-thread.js';
import type { CapabilityRevision } from '../evolution/capability-revision.js';
import type { FrozenActionExecution } from './action-persistence-port.js';
import type { MethodOutputProvenance } from './method-output-provenance.js';
import type { ProblemAnalysisResult } from './problem-analysis-model.js';
import { ResultViewSpecSchema } from './result-view.js';

export const ANALYSIS_RESULT_VERSION = 'analysis-result-v1';
const Text = z.string().min(1).max(2000);
const EvidenceRef = z.string().min(1).max(128);
export const AnalysisResultSchema = z
  .object({
    version: z.literal(ANALYSIS_RESULT_VERSION),
    problemId: z.string().uuid(),
    executionId: z.string().uuid(),
    methodRef: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('BUILTIN_BASELINE'), version: z.string(), digest: z.string().length(64) }).strict(),
      z.object({ kind: z.literal('LEARNED'), capabilityRevisionId: z.string().uuid() }).strict(),
    ]),
    summary: Text,
    claims: z
      .array(
        z
          .object({
            text: Text,
            kind: z.enum(['OBSERVED', 'COMPUTED', 'HYPOTHESIS', 'UNKNOWN']),
            evidenceRefs: z.array(EvidenceRef).max(22),
            computationStepRef: z.string().max(160).nullable(),
            conditions: z.array(Text).max(32),
          })
          .strict(),
      )
      .max(20),
    counterEvidence: z.array(z.object({ evidenceRef: EvidenceRef, affectsClaimIndexes: z.array(z.number().int().min(0).max(19)).max(20) }).strict()).max(22),
    unresolved: z.array(z.object({ variable: Text, whyItMatters: Text, nextObservation: Text.nullable() }).strict()).max(12),
    limits: z.array(Text).max(32),
    evidenceRefs: z.array(ProblemSourceRefSchema).max(22),
    methodResult: z.object({ view: ResultViewSpecSchema, output: z.unknown() }).strict().nullable(),
  })
  .strict()
  .superRefine((result, context) => {
    const refs = new Set(result.evidenceRefs.map((ref) => ref.evidenceSpanId));
    if (
      refs.size !== result.evidenceRefs.length ||
      (result.methodRef.kind === 'LEARNED') !== (result.methodResult !== null) ||
      result.claims.some((claim) => (claim.kind === 'COMPUTED') !== (claim.computationStepRef !== null) || claim.evidenceRefs.some((ref) => !refs.has(ref))) ||
      result.counterEvidence.some((item) => !refs.has(item.evidenceRef) || item.affectsClaimIndexes.some((index) => index >= result.claims.length))
    ) {
      context.addIssue({ code: 'custom', message: 'Analysis references or method output are inconsistent.' });
    }
  });
export type AnalysisResult = z.infer<typeof AnalysisResultSchema>;

export function readAnalysisResult(text: string): AnalysisResult | null {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = AnalysisResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function baselineAnalysisResult(result: ProblemAnalysisResult, execution: FrozenActionExecution): AnalysisResult {
  const ref = (alias: string) => {
    const evidence = execution.currentRefs[Number(alias.slice(1))];
    if (!/^e[0-9]{1,2}$/u.test(alias) || evidence === undefined) throw new Error('ACTION_RESULT_EVIDENCE_INVALID');
    return evidence.evidenceSpanId;
  };
  if (result.counterEvidence.some((item) => item.affectsClaimIndexes.some((index) => index >= result.claims.length)))
    throw new Error('ACTION_RESULT_EVIDENCE_INVALID');
  return AnalysisResultSchema.parse({
    version: ANALYSIS_RESULT_VERSION,
    problemId: execution.problemId,
    executionId: execution.executionId,
    methodRef: { kind: 'BUILTIN_BASELINE', version: execution.methodVersion, digest: execution.methodDigest },
    summary: result.summary,
    claims: [
      ...result.claims.map((claim) => ({
        text: claim.text,
        kind: claim.kind,
        evidenceRefs: claim.evidenceAliases.map(ref),
        computationStepRef: null,
        conditions: claim.conditions,
      })),
      ...result.hypotheses.map((text) => ({ text, kind: 'HYPOTHESIS', evidenceRefs: [], computationStepRef: null, conditions: [] })),
    ],
    counterEvidence: result.counterEvidence.map((item) => ({ evidenceRef: ref(item.evidenceAlias), affectsClaimIndexes: item.affectsClaimIndexes })),
    unresolved: result.unknowns.map((variable) => ({ variable, whyItMatters: 'The supplied evidence does not establish this.', nextObservation: null })),
    limits: result.limits,
    evidenceRefs: execution.currentRefs.map(({ sourceId, sourceRevisionId, evidenceSpanId }) => ({ sourceId, sourceRevisionId, evidenceSpanId })),
    methodResult: null,
  });
}

export function methodAnalysisResult(
  output: unknown,
  revision: CapabilityRevision,
  execution: FrozenActionExecution,
  provenance: MethodOutputProvenance,
): AnalysisResult {
  const result = interpretMethodAnalysis(
    {
      version: ANALYSIS_RESULT_VERSION,
      problemId: execution.problemId,
      executionId: execution.executionId,
      methodRef: { kind: 'LEARNED', capabilityRevisionId: revision.revisionId },
      summary: revision.specification.title,
      claims: [
        {
          text: 'The method produced the attached structured output; its interpretation is not independently verified.',
          kind: provenance.kind,
          evidenceRefs: execution.currentRefs.map((item) => item.evidenceSpanId),
          computationStepRef: provenance.computationStepRef,
          conditions: revision.specification.applicability.conditions,
        },
      ],
      counterEvidence: [],
      unresolved: [
        {
          variable: 'Whether this analysis resolves the user problem.',
          whyItMatters: 'Execution completion does not establish task success.',
          nextObservation: null,
        },
      ],
      limits: [
        ...revision.specification.applicability.exclusions,
        ...revision.specification.applicability.requiredInputs.map((input) => `Required input: ${input}`),
      ],
      evidenceRefs: execution.currentRefs.map(({ sourceId, sourceRevisionId, evidenceSpanId }) => ({ sourceId, sourceRevisionId, evidenceSpanId })),
      methodResult: { view: revision.specification.view, output },
    },
    provenance,
  );
  return AnalysisResultSchema.parse(result);
}

/** Bounded interpretation; Source parsing and output construction own full schema validation. */
export function interpretMethodAnalysis(result: AnalysisResult, provenance: MethodOutputProvenance | null): AnalysisResult {
  if (result.methodRef.kind !== 'LEARNED') return result;
  const qualification = 'This program processed unverified inference input; computation does not independently verify that input or its conclusions.';
  const unavailable = 'The committed producer or its input provenance cannot be reconstructed; this output is not established as a program computation.';
  const needsQualification = provenance?.kind === 'COMPUTED' && provenance.unverifiedInferenceInput;
  const fits =
    !needsQualification ||
    (result.claims.every((claim) => claim.conditions.includes(qualification) || claim.conditions.length < 32) &&
      (result.limits.includes(qualification) || result.limits.length < 32));
  // Learned results have one producer claim. Unknown historical shapes retain their content without asserting a producer.
  const established = fits && result.claims.length === 1 ? provenance : null;
  const note = established === null || established.kind === 'UNKNOWN' ? unavailable : needsQualification ? qualification : null;
  return {
    ...result,
    claims: result.claims.map((claim) => ({
      ...claim,
      kind: established?.kind ?? 'UNKNOWN',
      computationStepRef: established?.computationStepRef ?? null,
      conditions:
        established?.kind === 'COMPUTED' && needsQualification && !claim.conditions.includes(qualification)
          ? [...claim.conditions, qualification]
          : claim.conditions,
    })),
    limits: note !== null && !result.limits.includes(note) && result.limits.length < 32 ? [...result.limits, note] : result.limits,
  };
}

export function serializeAnalysisResult(result: AnalysisResult, maxBytes: number): string {
  const text = canonicalJsonScj1(result);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('ACTION_RESULT_BUDGET_EXCEEDED');
  return text;
}

export function renderAgentAnalysis(result: AnalysisResult, maxBytes = 16384): { text: string; state: 'COMPLETE' | 'LIMITED' } {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 256) throw new Error('ACTION_RENDER_BUDGET_INVALID');
  const header = 'Generated analysis material; task outcome unknown. OBSERVED is reported evidence, COMPUTED is a program output, HYPOTHESIS is unverified.';
  const essential = [
    header,
    ...result.claims.map((claim) =>
      [
        `${claim.kind}: ${claim.text}`,
        `Conditions: ${canonicalJsonScj1(claim.conditions)}`,
        `Evidence: ${claim.evidenceRefs.join(', ')}`,
        ...(claim.computationStepRef === null ? [] : [`Computation: ${claim.computationStepRef}`]),
      ].join('\n'),
    ),
    `Counterevidence: ${canonicalJsonScj1(result.counterEvidence)}`,
    `Unresolved: ${canonicalJsonScj1(result.unresolved)}`,
    `Limits: ${canonicalJsonScj1(result.limits)}`,
  ].join('\n');
  const complete = [
    essential,
    `Summary: ${result.summary}`,
    ...(result.methodResult === null ? [] : [`Method output: ${canonicalJsonScj1(result.methodResult.output)}`]),
    `References: ${canonicalJsonScj1(result.evidenceRefs)}`,
  ].join('\n');
  if (Buffer.byteLength(complete, 'utf8') <= maxBytes) return { text: complete, state: 'COMPLETE' };
  const limited = [
    essential,
    'LIMITED: summary or structured output omitted; read the generated Source for the full result.',
    `References: ${canonicalJsonScj1(result.evidenceRefs)}`,
  ].join('\n');
  if (Buffer.byteLength(limited, 'utf8') <= maxBytes) return { text: limited, state: 'LIMITED' };
  return { text: 'LIMITED: the required conditions, counterevidence and uncertainty do not fit. No conclusions delivered.', state: 'LIMITED' };
}
