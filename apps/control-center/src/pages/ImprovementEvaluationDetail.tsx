import type { EvolutionEvaluationDetailResponse, EvolutionOverviewResponse } from '@sapilume/core/control-center/evolution-contract';
import type { Dispatch, SetStateAction } from 'react';
import { evolutionClient } from '../api/evolution-client';
import primitives from '../components/primitives.module.css';
import { evolutionText } from '../i18n/evolution';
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
  const shadow = detail.evaluation.mode === 'SHADOW' ? shadowResult(detail.evaluation.result) : null;
  const shadowFailureCode = detail.evaluation.mode === 'SHADOW' ? shadowFailure(detail.evaluation.result) : null;
  return (
    <section className={primitives.surfaceCard} aria-labelledby="improvement-detail">
      <h2 id="improvement-detail">
        {label('blindTitle')} · {stateLabel(selectedState)}
      </h2>
      <p className={primitives.hint}>{label(detail.evaluation.intent === 'RENEW_ACTIVE' ? 'renewalExplanation' : 'blindExplanation')}</p>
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
        const key = `${detail.evaluation.evaluationId}:${unit.unitId}`;
        const renewal = detail.evaluation.intent === 'RENEW_ACTIVE';
        const draft = drafts[key] ?? { choice: unit.acceptabilityChoice ?? unit.choice ?? '', note: '' };
        return (
          <article className={styles.unit} key={key}>
            <h3>
              {unit.split === 'TRAINING' ? label('training') : label('verification')} · {unit.ordinal + 1}
            </h3>
            {renewal ? (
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
            {unit.candidateSide === null ? null : <p>{unit.candidateSide === 'LEFT' ? label('candidateLeft') : label('candidateRight')}</p>}
            {selectedState !== 'AWAITING_JUDGMENT' || unit.leftContent === null || (!renewal && unit.rightContent === null) ? null : (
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
      candidateBudget === null ||
      detail.evaluation.baselineBudgetPercent === null ||
      overview?.policy === null ||
      overview === null ? null : (
        <div className={styles.approval}>
          <h3>{label('candidate')}</h3>
          {detail.evaluation.intent === 'RENEW_ACTIVE' ? (
            <p>{label('renewalExplanation')}</p>
          ) : (
            <p>
              {label('baseBudget')}: {detail.evaluation.baselineBudgetPercent}% → {label('newBudget')}: {candidateBudget}%
            </p>
          )}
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
      ['AWAITING_JUDGMENT', 'PASS'].includes(detail.evaluation.state) &&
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
