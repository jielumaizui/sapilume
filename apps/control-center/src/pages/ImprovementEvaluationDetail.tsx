import type { EvolutionEvaluationDetailResponse, EvolutionOverviewResponse } from '@sapilume/core/control-center/evolution-contract';
import type { Dispatch, SetStateAction } from 'react';
import { evolutionClient } from '../api/evolution-client';
import primitives from '../components/primitives.module.css';
import { evolutionText, nudgeRatingKey } from '../i18n/evolution';
import styles from './improvements.module.css';

type PairedChoice = 'A' | 'B' | 'TIE' | 'BOTH_BAD' | 'UNKNOWN';
type AcceptabilityChoice = 'ACCEPTABLE' | 'UNACCEPTABLE' | 'HARMFUL' | 'UNKNOWN';
type Choice = PairedChoice | AcceptabilityChoice;
export type Draft = { choice: Choice | ''; note: string };
type Label = (key: Parameters<typeof evolutionText>[0]) => string;
type Mutate = (operation: () => Promise<unknown>) => Promise<boolean>;

function optionalBudget(bundle: unknown): number | null {
  if (bundle === null || typeof bundle !== 'object' || !('context' in bundle)) return null;
  const context = bundle.context;
  if (context === null || typeof context !== 'object' || !('optionalBudgetPercent' in context)) return null;
  return typeof context.optionalBudgetPercent === 'number' ? context.optionalBudgetPercent : null;
}

function cognitionPolicy(bundle: unknown): { guidanceText: string; maxRetryRounds: number | null } | null {
  if (bundle === null || typeof bundle !== 'object' || !('cognition' in bundle)) return null;
  const cognition = bundle.cognition;
  if (cognition === null || typeof cognition !== 'object' || !('guidanceText' in cognition) || !('maxRetryRounds' in cognition)) return null;
  return typeof cognition.guidanceText === 'string' && (cognition.maxRetryRounds === null || typeof cognition.maxRetryRounds === 'number')
    ? { guidanceText: cognition.guidanceText, maxRetryRounds: cognition.maxRetryRounds }
    : null;
}

function routeProfileId(bundle: unknown): string | null {
  if (bundle === null || typeof bundle !== 'object' || !('llm' in bundle)) return null;
  const llm = bundle.llm;
  return llm !== null && typeof llm === 'object' && 'profileRef' in llm && typeof llm.profileRef === 'string' ? llm.profileRef : null;
}

function nudgeMode(bundle: unknown): 'NORMAL' | 'QUIET' | null {
  if (bundle === null || typeof bundle !== 'object' || !('nudge' in bundle)) return null;
  const nudge = bundle.nudge;
  return nudge !== null && typeof nudge === 'object' && 'mode' in nudge && (nudge.mode === 'NORMAL' || nudge.mode === 'QUIET') ? nudge.mode : null;
}

type CalibrationResult = {
  state: string;
  binaryCount: number;
  brier: number | null;
  bias: number | null;
  counts: { win: number; loss: number; tie: number; bothBad: number; unknown: number };
};

function calibrationResult(result: unknown): CalibrationResult | null {
  if (result === null || typeof result !== 'object' || !('calibration' in result)) return null;
  const calibration = result.calibration;
  if (
    calibration === null ||
    typeof calibration !== 'object' ||
    !('counts' in calibration) ||
    calibration.counts === null ||
    typeof calibration.counts !== 'object'
  )
    return null;
  const counts = calibration.counts as Record<string, unknown>;
  if (
    !['win', 'loss', 'tie', 'bothBad', 'unknown'].every((key) => typeof counts[key] === 'number') ||
    !('state' in calibration) ||
    typeof calibration.state !== 'string' ||
    !('binaryCount' in calibration) ||
    typeof calibration.binaryCount !== 'number' ||
    !('brier' in calibration) ||
    (calibration.brier !== null && typeof calibration.brier !== 'number') ||
    !('bias' in calibration) ||
    (calibration.bias !== null && typeof calibration.bias !== 'number')
  )
    return null;
  return calibration as CalibrationResult;
}

function shadowResult(result: unknown): { total: number; evaluable: number; technicalViolations: number; unknown: number; unjudged: number } | null {
  if (result === null || typeof result !== 'object') return null;
  const value = result as Record<string, unknown>;
  const counts = ['total', 'evaluable', 'technicalViolations', 'unknown', 'unjudged'] as const;
  if (counts.some((key) => !Number.isSafeInteger(value[key]) || (value[key] as number) < 0)) return null;
  return value as { total: number; evaluable: number; technicalViolations: number; unknown: number; unjudged: number };
}

function shadowFailure(result: unknown): string | null {
  if (result === null || typeof result !== 'object' || !('reasonCode' in result)) return null;
  return typeof result.reasonCode === 'string' && result.reasonCode !== 'SHADOW_OBSERVATION_ONLY' ? result.reasonCode : null;
}

export function EvaluationDetail({
  detail,
  drafts,
  setDrafts,
  busy,
  detailPaging,
  loadMoreUnits,
  overview,
  mutate,
  label,
  stateLabel,
}: {
  detail: EvolutionEvaluationDetailResponse;
  drafts: Record<string, Draft>;
  setDrafts: Dispatch<SetStateAction<Record<string, Draft>>>;
  busy: boolean;
  detailPaging: boolean;
  loadMoreUnits: () => Promise<void>;
  overview: EvolutionOverviewResponse | null;
  mutate: Mutate;
  label: Label;
  stateLabel: (state: string) => string;
}) {
  const selectedState = detail.evaluation.state;
  const candidateBudget = optionalBudget(detail.evaluation.bundle);
  const candidateCognition = cognitionPolicy(detail.evaluation.bundle);
  const candidateRouteProfile = routeProfileId(detail.evaluation.bundle);
  const candidateNudgeMode = nudgeMode(detail.evaluation.bundle);
  const nudge = detail.evaluation.target === 'IMPROVEMENT_NUDGE_V1';
  const renewalEvaluation = detail.evaluation.intent === 'RENEW_ACTIVE';
  const retry = detail.evaluation.target === 'COGNITION_RETRY_BUDGET_V1' && !renewalEvaluation;
  const shadow = detail.evaluation.mode === 'SHADOW' ? shadowResult(detail.evaluation.result) : null;
  const shadowFailureCode = detail.evaluation.mode === 'SHADOW' ? shadowFailure(detail.evaluation.result) : null;
  const calibration = calibrationResult(detail.evaluation.result);
  return (
    <section className={primitives.surfaceCard} aria-labelledby="improvement-detail">
      <h2 id="improvement-detail">
        {label(renewalEvaluation ? 'renewalTitle' : nudge ? 'nudgeEvaluation' : retry ? 'retryTitle' : 'blindTitle')} · {stateLabel(selectedState)}
      </h2>
      <p className={primitives.hint}>
        {label(nudge ? 'nudgeSmallSample' : renewalEvaluation ? 'renewalExplanation' : retry ? 'retryExplanation' : 'blindExplanation')}
      </p>
      {calibration === null ? null : (
        <p>
          {label('calibrationCounts')}: {calibration.counts.win}/{calibration.counts.tie}/{calibration.counts.loss}/{calibration.counts.bothBad}/
          {calibration.counts.unknown} ·{' '}
          {calibration.brier === null
            ? label('calibrationUnavailable')
            : `${label('brier')}: ${calibration.brier.toFixed(3)} · ${label('calibrationBias')}: ${calibration.bias!.toFixed(3)}`}{' '}
          ({calibration.binaryCount})
        </p>
      )}
      {calibration === null ? null : detail.reliability.bins === null ? (
        <p>
          {label('reliabilityInsufficient')} ({detail.reliability.sampleCount})
        </p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">% </th>
              <th scope="col">{label('reliabilityPredicted')}</th>
              <th scope="col">{label('reliabilityObserved')}</th>
              <th scope="col">n</th>
            </tr>
          </thead>
          <tbody>
            {detail.reliability.bins.map((bin) => (
              <tr key={bin.lower}>
                <th scope="row">
                  {Math.round(bin.lower * 100)}–{Math.round(bin.upper * 100)}
                </th>
                <td>{bin.predicted === null ? '—' : `${Math.round(bin.predicted * 100)}%`}</td>
                <td>{bin.observed === null ? '—' : `${Math.round(bin.observed * 100)}%`}</td>
                <td>{bin.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {shadow === null ? null : (
        <p>
          {label('shadowResult')}: {label('shadowEvaluable')} {shadow.evaluable}/{shadow.total} · {label('shadowTechnicalViolations')}{' '}
          {shadow.technicalViolations} · {label('shadowUnknown')} {shadow.unknown} · {label('shadowUnjudged')} {shadow.unjudged}
        </p>
      )}
      {shadowFailureCode === null ? null : (
        <p role="alert">
          {label('shadowFailed')}: {shadowFailureCode}
        </p>
      )}
      {detail.evaluation.mode === 'OFFLINE' && ['PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT'].includes(selectedState) ? (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void mutate(() =>
              evolutionClient.cancelEvaluation(detail.evaluation.evaluationId, {
                commandId: crypto.randomUUID(),
                expectedRevision: detail.evaluation.revision,
              }),
            )
          }
        >
          {label('cancelEvaluation')}
        </button>
      ) : null}
      {detail.units.map((unit) => {
        if (unit.consumer === 'NUDGE')
          return (
            <article className={styles.unit} key={`${detail.evaluation.evaluationId}:${unit.unitId}`}>
              <h3>
                {label(unit.split === 'TRAINING' ? 'training' : 'verification')} · {unit.ordinal + 1}
              </h3>
              <p>{unit.nudgePresentedAtMs === null ? label('unavailable') : new Date(unit.nudgePresentedAtMs).toISOString().slice(0, 10)}</p>
              <p>{unit.nudgeRating === null ? label('unavailable') : label(nudgeRatingKey(unit.nudgeRating))}</p>
            </article>
          );
        const key = `${detail.evaluation.evaluationId}:${unit.unitId}`;
        const renewal = detail.evaluation.intent === 'RENEW_ACTIVE';
        const retryComparison = unit.consumer === 'CG_RETRY' && !renewal;
        const routeConsumer =
          unit.consumer === 'MODEL_ROUTE_INTERPRETATION' || unit.consumer === 'MODEL_ROUTE_CONSOLIDATION' || unit.consumer === 'MODEL_ROUTE_QA';
        const draft = drafts[key] ?? { choice: unit.acceptabilityChoice ?? unit.choice ?? '', note: '' };
        return (
          <article className={styles.unit} key={key}>
            <h3>
              {unit.split === 'TRAINING' ? label('training') : label('verification')} · {unit.ordinal + 1}
            </h3>
            {renewal || routeConsumer ? (
              <p>
                {label(
                  unit.consumer === 'CONTEXT'
                    ? 'consumerContext'
                    : unit.consumer === 'CG_GUIDANCE'
                      ? 'consumerGuidance'
                      : unit.consumer === 'CG_RETRY'
                        ? 'consumerRetry'
                        : unit.consumer === 'MODEL_ROUTE_INTERPRETATION'
                          ? 'consumerInterpretation'
                          : unit.consumer === 'MODEL_ROUTE_CONSOLIDATION'
                            ? 'consumerConsolidation'
                            : 'consumerQa',
                )}
              </p>
            ) : null}
            {retryComparison ? (
              <p>
                {label('retryClassification')}: {unit.retryComparison?.kind ?? label('unavailable')} · {label('retryBaselineAttempts')}:{' '}
                {unit.retryComparison?.baselineAttempts ?? label('unavailable')} → {label('retryCandidateAttempts')}:{' '}
                {unit.retryComparison?.candidateAttempts ?? label('unavailable')}
              </p>
            ) : renewal ? (
              <div>
                <h4>{label('currentOutput')}</h4>
                <pre>{unit.leftContent ?? label('unavailable')}</pre>
              </div>
            ) : (
              <div className={styles.pair}>
                <div>
                  <h4>{label('left')}</h4>
                  <pre>{unit.leftContent ?? label('unavailable')}</pre>
                </div>
                <div>
                  <h4>{label('right')}</h4>
                  <pre>{unit.rightContent ?? label('unavailable')}</pre>
                </div>
              </div>
            )}
            {retryComparison || unit.candidateSide === null ? null : <p>{unit.candidateSide === 'LEFT' ? label('candidateLeft') : label('candidateRight')}</p>}
            {retryComparison || selectedState !== 'AWAITING_JUDGMENT' || unit.leftContent === null || (!renewal && unit.rightContent === null) ? null : (
              <div className={styles.judgment}>
                <label className={styles.field}>
                  <span>{label('choose')}</span>
                  <select
                    value={draft.choice}
                    disabled={busy}
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        [key]: { ...draft, choice: event.target.value as Choice | '' },
                      }))
                    }
                  >
                    <option value="">{label('choosePrompt')}</option>
                    {renewal ? (
                      <>
                        <option value="ACCEPTABLE">{label('chooseAcceptable')}</option>
                        <option value="UNACCEPTABLE">{label('chooseUnacceptable')}</option>
                        <option value="HARMFUL">{label('chooseHarmful')}</option>
                      </>
                    ) : (
                      <>
                        <option value="A">{label('chooseA')}</option>
                        <option value="B">{label('chooseB')}</option>
                        <option value="TIE">{label('chooseTie')}</option>
                        <option value="BOTH_BAD">{label('chooseBothBad')}</option>
                      </>
                    )}
                    <option value="UNKNOWN">{label('chooseUnknown')}</option>
                  </select>
                </label>
                <label className={styles.field}>
                  <span>{label('note')}</span>
                  <textarea
                    value={draft.note}
                    maxLength={1000}
                    disabled={busy}
                    onChange={(event) => setDrafts((current) => ({ ...current, [key]: { ...draft, note: event.target.value } }))}
                  />
                </label>
                <button
                  type="button"
                  disabled={busy || draft.choice === ''}
                  onClick={() => {
                    if (draft.choice === '' || detail === null) return;
                    const command = {
                      commandId: crypto.randomUUID(),
                      expectedEvaluationRevision: detail.evaluation.revision,
                      expectedJudgmentRevision: unit.judgmentRevision,
                    };
                    const identity = {
                      judgmentId: unit.judgmentId ?? crypto.randomUUID(),
                      evaluationId: detail.evaluation.evaluationId,
                      unitId: unit.unitId,
                      validityGeneration: detail.evaluation.validityGeneration,
                      note: draft.note,
                      reportedBy: 'USER' as const,
                    };
                    void mutate(() =>
                      renewal
                        ? evolutionClient.judgeAcceptability({
                            ...command,
                            judgment: {
                              ...identity,
                              kind: 'AcceptabilityJudgmentV1',
                              choice: draft.choice as AcceptabilityChoice,
                            },
                          })
                        : evolutionClient.judge({
                            ...command,
                            judgment: {
                              ...identity,
                              kind: 'PairedComparisonJudgmentV1',
                              choice: draft.choice as PairedChoice,
                            },
                          }),
                    );
                  }}
                >
                  {label('submitJudgment')}
                </button>
              </div>
            )}
          </article>
        );
      })}
      {detail.nextOrdinal === null ? null : (
        <button type="button" disabled={detailPaging} onClick={() => void loadMoreUnits()}>
          {label('more')}
        </button>
      )}
      {selectedState !== 'PASS' ||
      (detail.evaluation.target === 'CONTEXT_SELECTION_V1' && (candidateBudget === null || detail.evaluation.baselineBudgetPercent === null)) ||
      (detail.evaluation.target === 'SAPILUME_LLM_ROUTE_V1'
        ? candidateRouteProfile === null
        : detail.evaluation.target !== 'CONTEXT_SELECTION_V1' && !nudge && candidateCognition === null) ||
      (nudge && candidateNudgeMode === null) ||
      overview?.policy === null ||
      overview === null ? null : (
        <div className={styles.approval}>
          <h3>{label('candidate')}</h3>
          {detail.evaluation.intent === 'RENEW_ACTIVE' ? (
            <p>{label('renewalExplanation')}</p>
          ) : nudge ? (
            <p>
              {label('nudgeLimit')}: {label(candidateNudgeMode === 'QUIET' ? 'nudgeQuiet' : 'nudgeNormal')}
            </p>
          ) : detail.evaluation.target === 'COGNITION_GUIDANCE_V1' ? (
            <div>
              <p>{label('guidanceAsset')}</p>
              <pre>{candidateCognition?.guidanceText}</pre>
            </div>
          ) : retry ? (
            <p>
              {label('retryCap')}: {candidateCognition?.maxRetryRounds}
            </p>
          ) : detail.evaluation.target === 'SAPILUME_LLM_ROUTE_V1' ? (
            <p>
              {label('routeProfile')}: {candidateRouteProfile}
            </p>
          ) : (
            <p>
              {label('baseBudget')}: {detail.evaluation.baselineBudgetPercent}% → {label('newBudget')}: {candidateBudget}%
            </p>
          )}
          {candidateRouteProfile !== null && detail.evaluation.target !== 'SAPILUME_LLM_ROUTE_V1' ? (
            <p>
              {label('routeProfile')}: {candidateRouteProfile}
            </p>
          ) : null}
          <button
            type="button"
            disabled={busy || !overview.enabled || overview.policy.activeEvaluationId === detail.evaluation.evaluationId}
            onClick={() =>
              void mutate(() =>
                evolutionClient.activate({
                  commandId: crypto.randomUUID(),
                  evaluationId: detail.evaluation.evaluationId,
                  expectedProgrammeRevision: overview.revision,
                  expectedEvaluationRevision: detail.evaluation.revision,
                  expectedPolicyRevision: overview.policy!.revision,
                }),
              )
            }
          >
            {label(detail.evaluation.intent === 'RENEW_ACTIVE' ? 'renewalApproval' : 'approve')}
          </button>
        </div>
      )}
      {overview?.policy &&
      detail.evaluation.candidateId &&
      detail.evaluation.mode === 'OFFLINE' &&
      detail.evaluation.intent === 'NEW_CANDIDATE' &&
      (detail.evaluation.target === 'CONTEXT_SELECTION_V1'
        ? ['AWAITING_JUDGMENT', 'PASS'].includes(detail.evaluation.state)
        : ['COGNITION_GUIDANCE_V1', 'COGNITION_RETRY_BUDGET_V1'].includes(detail.evaluation.target) && detail.evaluation.state === 'PASS') &&
      detail.evaluation.candidateId !== overview.policy.activeCandidateId &&
      overview.shadow === null ? (
        <button
          type="button"
          disabled={busy || !overview.enabled}
          onClick={() =>
            void mutate(() =>
              evolutionClient.startShadow({
                commandId: crypto.randomUUID(),
                candidateId: detail.evaluation.candidateId!,
                expectedBaselineRevision: overview.policy!.revision,
              }),
            )
          }
        >
          {label('shadowStart')}
        </button>
      ) : null}
    </section>
  );
}
