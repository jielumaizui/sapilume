import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ProblemSourceRefSchema } from '../cognition/problem-thread.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';

export const AcceptCapabilityTaskSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    problemId: z.string().uuid(),
    inputRefs: z.array(ProblemSourceRefSchema).max(20),
    method: z.union([z.enum(['AUTO', 'BASELINE']), z.string().uuid()]),
  })
  .strict();
export type AcceptCapabilityTask = z.infer<typeof AcceptCapabilityTaskSchema>;

export const BASELINE_GRAPH = [
  { nodeId: 1, kind: 'READ_EVIDENCE', next: 2 },
  { nodeId: 2, kind: 'SELECT_CONTEXT', next: 3 },
  { nodeId: 3, kind: 'INFER', nextReady: 6, nextObservation: 4 },
  { nodeId: 4, kind: 'REQUEST_OBSERVATION', next: 5 },
  { nodeId: 5, kind: 'INFER_ONCE', next: 6 },
  { nodeId: 6, kind: 'EMIT_RESULT', next: null },
] as const;
export const BASELINE_METHOD_VERSION = 'BUILTIN_BASELINE_V2';
export const BASELINE_METHOD_DIGEST = createHash('sha256')
  .update(
    canonicalJsonScj1({
      method: BASELINE_METHOD_VERSION,
      graph: BASELINE_GRAPH,
    }),
  )
  .digest('hex');
export const BASELINE_BUDGET = { modelCalls: 2, maxOutputBytes: 16384 } as const;

export type { ActionExecution } from './action-execution-contract.js';

export const ProblemUserAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('USER_TEXT'), text: z.string().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal('USER_SOURCE'), sourceRef: ProblemSourceRefSchema }).strict(),
  z.object({ kind: z.literal('ACCEPTED_SOURCE'), sourceRef: ProblemSourceRefSchema, role: z.enum(['USER', 'OBSERVATION', 'AGENT_GENERATED']) }).strict(),
]);
export const ContinueCapabilityTaskSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    problemId: z.string().uuid(),
    requestRef: z.string().min(1).max(128),
    expectedExecutionRevision: z.number().int().positive(),
    expectedProblemRevision: z.number().int().positive(),
    answer: ProblemUserAnswerSchema,
  })
  .strict();
export const ReportProblemOutcomeSchema = z
  .object({
    requestId: z.string().min(1).max(128),
    episodeId: z.string().uuid(),
    executionId: z.string().uuid(),
    expectedProblemRevision: z.number().int().positive(),
    answer: ProblemUserAnswerSchema,
  })
  .strict();
