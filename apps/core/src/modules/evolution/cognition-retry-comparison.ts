import type { CognitionFailureTrace } from '../cognition/cognition-failure-trace.js';
import { createHash } from 'node:crypto';
import { COGNITION_PROMPT_VERSION } from '../cognition/cognition-model-port.js';

export function cognitionRetryProfileDigest(profile: {
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly destinationFingerprint: string;
  readonly capabilityFingerprint: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([profile.profileId, profile.profileGeneration, profile.destinationFingerprint, profile.capabilityFingerprint, COGNITION_PROMPT_VERSION]),
    )
    .digest('hex');
}

export type RetryComparisonKind = 'INPUT_UNAVAILABLE' | 'CENSORED' | 'SAME_SUCCESS' | 'RECOVERY_GAIN' | 'RECOVERY_LOSS' | 'REMAINED_FAILED';

export interface RetryComparison {
  readonly kind: RetryComparisonKind;
  readonly baselineAttempts: number | null;
  readonly candidateAttempts: number | null;
  readonly baselineLatencyMs: number | null;
  readonly candidateLatencyMs: number | null;
}

export interface CognitionRetryObservation {
  readonly observationId: string;
  readonly evaluationId: string;
  readonly candidateId: string;
  readonly cursor: number;
  readonly baselineCap: number;
  readonly candidateCap: number;
  readonly profileBindingDigest: string;
  readonly guidanceAssetId: string | null;
}

function traceComplete(trace: CognitionFailureTrace): boolean {
  const preparation = trace.preparation;
  const rounds = trace.rounds;
  if (
    preparation === null ||
    trace.orphanAttemptCount !== 0 ||
    trace.effectiveMaxRounds === null ||
    !Number.isInteger(trace.effectiveMaxRounds) ||
    trace.effectiveMaxRounds < 1 ||
    trace.effectiveMaxRounds > 3 ||
    trace.terminalAtMs < trace.createdAtMs ||
    rounds.length < 1 ||
    rounds.length > trace.effectiveMaxRounds
  )
    return false;
  for (const [index, round] of rounds.entries()) {
    if (
      round.roundNo !== index + 1 ||
      round.inputBindingDigest !== preparation.inputBindingDigest ||
      round.attemptLimit !== preparation.attemptLimit ||
      round.repairLimit !== preparation.repairLimit ||
      round.repairUsed < 0 ||
      round.repairUsed > preparation.repairLimit ||
      round.httpAttempts < 1 ||
      round.httpAttempts > preparation.attemptLimit ||
      round.httpAttempts !== round.attempts.length ||
      !Number.isSafeInteger(round.latencyMs) ||
      round.latencyMs < 0 ||
      round.attempts.some(
        (attempt, ordinal) =>
          attempt.ordinal !== ordinal + 1 ||
          attempt.roundNo !== round.roundNo ||
          attempt.state === 'SENT' ||
          attempt.state === 'UNKNOWN' ||
          attempt.profileId !== preparation.profileId ||
          attempt.profileGeneration !== preparation.profileGeneration ||
          attempt.destinationFingerprint !== preparation.destinationFingerprint,
      )
    )
      return false;
    if (index < rounds.length - 1 && round.status !== 'TRANSIENT_FAILURE' && round.status !== 'ABORTED') return false;
  }
  const last = rounds.at(-1)!;
  if (trace.state === 'completed') return last.status === 'SUCCEEDED';
  if (last.status === 'PERMANENT_FAILURE') return true;
  return (last.status === 'TRANSIENT_FAILURE' || last.status === 'ABORTED') && rounds.length === trace.effectiveMaxRounds;
}

function outcomeAt(trace: CognitionFailureTrace, cap: number): { readonly success: boolean; readonly attempts: number; readonly latencyMs: number } | null {
  let attempts = 0;
  let latencyMs = 0;
  for (const round of trace.rounds) {
    if (round.roundNo > cap) break;
    attempts += round.httpAttempts;
    latencyMs += round.latencyMs;
    if (round.status === 'SUCCEEDED') return { success: true, attempts, latencyMs };
    if (round.status === 'PERMANENT_FAILURE') return { success: false, attempts, latencyMs };
  }
  return trace.rounds.length >= cap ? { success: false, attempts, latencyMs } : null;
}

export function compareCognitionRetryTrace(trace: CognitionFailureTrace, baselineCap: number, candidateCap: number): RetryComparison {
  if (
    !Number.isInteger(baselineCap) ||
    !Number.isInteger(candidateCap) ||
    baselineCap < 1 ||
    candidateCap < 1 ||
    baselineCap > 3 ||
    candidateCap > 3 ||
    Math.abs(baselineCap - candidateCap) !== 1 ||
    !traceComplete(trace)
  )
    return { kind: 'INPUT_UNAVAILABLE', baselineAttempts: null, candidateAttempts: null, baselineLatencyMs: null, candidateLatencyMs: null };
  const baseline = outcomeAt(trace, baselineCap);
  const candidate = outcomeAt(trace, candidateCap);
  if (baseline === null || candidate === null)
    return {
      kind: 'CENSORED',
      baselineAttempts: baseline?.attempts ?? null,
      candidateAttempts: candidate?.attempts ?? null,
      baselineLatencyMs: baseline?.latencyMs ?? null,
      candidateLatencyMs: candidate?.latencyMs ?? null,
    };
  const kind = baseline.success ? (candidate.success ? 'SAME_SUCCESS' : 'RECOVERY_LOSS') : candidate.success ? 'RECOVERY_GAIN' : 'REMAINED_FAILED';
  return {
    kind,
    baselineAttempts: baseline.attempts,
    candidateAttempts: candidate.attempts,
    baselineLatencyMs: baseline.latencyMs,
    candidateLatencyMs: candidate.latencyMs,
  };
}

export function cognitionRetryContinuationFact(
  trace: CognitionFailureTrace,
  cap: number,
): {
  readonly kind: 'SUCCESS' | 'FAILED' | 'INPUT_UNAVAILABLE';
  readonly attempts: number | null;
  readonly latencyMs: number | null;
  readonly lateRecovery: boolean;
} {
  if (!Number.isInteger(cap) || cap < 1 || cap > 3 || !traceComplete(trace))
    return { kind: 'INPUT_UNAVAILABLE', attempts: null, latencyMs: null, lateRecovery: false };
  const outcome = outcomeAt(trace, cap);
  if (outcome === null) return { kind: 'INPUT_UNAVAILABLE', attempts: null, latencyMs: null, lateRecovery: false };
  return {
    kind: outcome.success ? 'SUCCESS' : 'FAILED',
    attempts: outcome.attempts,
    latencyMs: outcome.latencyMs,
    lateRecovery: outcome.success && trace.rounds.some((round) => round.roundNo < cap && round.status !== 'SUCCEEDED'),
  };
}
