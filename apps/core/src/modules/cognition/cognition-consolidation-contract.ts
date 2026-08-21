import { z } from 'zod';
import { AllowedInfluenceSchema, type AllowedInfluence } from './cognition-domain-contract.js';
import type { CognitionTargetSpanRef } from './cognition-contract.js';

const ConsolidationReasonCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u);

export const COGNITION_CONSOLIDATION_MIN_HEADS = 2;
export const COGNITION_CONSOLIDATION_MAX_HEADS = 8;
export const COGNITION_CONSOLIDATION_MAX_SPANS = 16;
export const COGNITION_CONSOLIDATION_MAX_CUTS_PER_EPISODE = 16;
export const COGNITION_CONSOLIDATION_MAX_DENIED_AGENTS = 64;

export const CognitionConsolidationJudgmentSchema = z.discriminatedUnion('decision', [
  z
    .object({
      decision: z.literal('NO_CHANGE'),
      reasonCode: ConsolidationReasonCodeSchema,
    })
    .strict(),
  z
    .object({
      decision: z.literal('PROPOSE'),
      reasonCode: ConsolidationReasonCodeSchema,
    })
    .strict(),
]);
export type CognitionConsolidationJudgment = z.infer<typeof CognitionConsolidationJudgmentSchema>;

export interface CognitionConsolidationCutRecord {
  readonly cutId: string;
  readonly operationId: string;
  readonly episodeId: string;
  readonly subjectKey: string;
  readonly cutSeq: number;
  readonly cutDigest: string;
  readonly inputRevisionIds: readonly string[];
  readonly evidenceSpanRefs: readonly CognitionTargetSpanRef[];
  readonly allowedInfluence: readonly AllowedInfluence[];
  readonly deniedAgentIds: readonly string[];
  readonly createdAtMs: number;
}

export type CognitionConsolidationCutPlan = Omit<CognitionConsolidationCutRecord, 'cutId' | 'operationId' | 'cutDigest' | 'createdAtMs'>;

export interface CognitionConsolidationPersistence {
  planConsolidationCuts(input: { readonly episodeId: string; readonly subjectKey: string }): readonly CognitionConsolidationCutPlan[];
  insertConsolidationCut(record: CognitionConsolidationCutRecord): void;
  getConsolidationCut(operationId: string): CognitionConsolidationCutRecord | null;
  currentConsolidationDeniedAgentIds(inputRevisionIds: readonly string[]): readonly string[];
  applyConsolidationDeniedAgents(cognitionId: string, agentRegistrationIds: readonly string[], userId: string, nowMs: number): void;
}

export const ConsolidationCutJsonSchema = z
  .object({
    inputRevisionIds: z.array(z.string().min(1)).min(COGNITION_CONSOLIDATION_MIN_HEADS).max(COGNITION_CONSOLIDATION_MAX_HEADS),
    evidenceSpanRefs: z
      .array(
        z
          .object({
            evidenceSpanId: z.string().min(1),
            sourceRevisionId: z.string().min(1),
            sourceId: z.string().min(1),
          })
          .strict(),
      )
      .min(1)
      .max(COGNITION_CONSOLIDATION_MAX_SPANS),
    allowedInfluence: z.array(AllowedInfluenceSchema).min(1),
    deniedAgentIds: z.array(z.string().min(1)).max(COGNITION_CONSOLIDATION_MAX_DENIED_AGENTS),
  })
  .strict();
