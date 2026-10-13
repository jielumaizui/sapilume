import type { EvolutionEvaluationDetailResponse, EvolutionOverviewResponse } from '@sapilume/core/control-center/evolution-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import type { Dispatch, SetStateAction } from 'react';
import { capabilityClient } from '../api/capability-client';
import { evolutionClient } from '../api/evolution-client';
import primitives from '../components/primitives.module.css';
import { useCommandRecovery } from '../hooks/useCommandRecovery';
import { evolutionPolicyValueText, evolutionReasonText, evolutionText, nudgeRatingKey } from '../i18n/evolution';
import styles from './improvements.module.css';
import { ProductChangeProposalLink } from './ProductChangePanel';

type PairedChoice = 'A' | 'B' | 'TIE' | 'BOTH_BAD' | 'UNKNOWN';
type AcceptabilityChoice = 'ACCEPTABLE' | 'UNACCEPTABLE' | 'HARMFUL' | 'UNKNOWN';
type Choice = PairedChoice | AcceptabilityChoice;
export type Draft = { choice: Choice | ''; note: string };
type Label = (key: Parameters<typeof evolutionText>[0]) => string;
type Mutate = (operation: () => Promise<unknown>) => Promise<boolean>;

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
  previousUnits = null,
  overview,
  mutate,
  label,
  stateLabel,
  locale,
}: {
  detail: EvolutionEvaluationDetailResponse;
  drafts: Record<string, Draft>;
  setDrafts: Dispatch<SetStateAction<Record<string, Draft>>>;
  busy: boolean;
  detailPaging: boolean;
  loadMoreUnits: () => Promise<void>;
  previousUnits?: (() => void) | null;
  overview: EvolutionOverviewResponse | null;
  mutate: Mutate;
  label: Label;
  stateLabel: (state: string) => string;
  locale: Locale;
}) {
  const selectedState = detail.evaluation.state;
  const candidate = detail.evaluation.bundle;
  const baseline = detail.evaluation.baselineBundle;
  const candidateBudget = candidate?.context.optionalBudgetPercent ?? null;
  const candidateCognition = candidate?.cognition ?? null;
  const candidateRouteProfile = candidate?.llm.profileRef ?? null;
  const candidateNudgeMode = candidate?.nudge.mode ?? null;
  const nudge = detail.evaluation.target === 'IMPROVEMENT_NUDGE_V1';
  const capability = detail.evaluation.target === 'TASK_CAPABILITY_V1';
  const delivery = detail.evaluation.target === 'DECISION_SUPPORT_DELIVERY_V1';
  const candidateDelivery = candidate !== null && 'decisionSupportDelivery' in candidate ? candidate.decisionSupportDelivery : null;
  const baselineDelivery = baseline !== null && 'decisionSupportDelivery' in baseline ? baseline.decisionSupportDelivery : null;
  const renewalEvaluation = detail.evaluation.intent === 'RENEW_ACTIVE';
  const retry = detail.evaluation.target === 'COGNITION_RETRY_BUDGET_V1' && !renewalEvaluation;
  const shadow = detail.evaluation.mode === 'SHADOW' ? shadowResult(detail.evaluation.result) : null;
  const shadowFailureCode = detail.evaluation.mode === 'SHADOW' ? shadowFailure(detail.evaluation.result) : null;
  const calibration = calibrationResult(detail.evaluation.result);
  return (
    <section className={primitives.surfaceCard} aria-labelledby="improvement-detail">
      <h2 id="improvement-detail">
        {capability
          ? locale === 'zh'
            ? '能力验证'
            : 'Capability validation'
          : delivery
            ? locale === 'zh'
              ? '判断支持交付评价'
              : 'Decision-support delivery evaluation'
            : label(renewalEvaluation ? 'renewalTitle' : nudge ? 'nudgeEvaluation' : retry ? 'retryTitle' : 'blindTitle')}{' '}
        · {stateLabel(selectedState)}
      </h2>
      <p className={primitives.hint}>
        {capability
          ? locale === 'zh'
            ? '通过独立验证的版本可用于后续任务；验证结果与真实使用收益分别记录。'
            : 'Versions passing independent validation can serve later tasks; validation and real-use benefits are recorded separately.'
          : delivery
            ? selectedState === 'INSUFFICIENT'
              ? locale === 'zh'
                ? '候选已冻结，等待后续独立会话的明确反馈；尚不能激活。'
                : 'Candidate frozen; a later independent session with explicit feedback is still required before activation.'
              : locale === 'zh'
                ? '一次只改变展示节奏或深度；用户设置和包络始终优先。'
                : 'Only cadence or depth changes at once; user settings and the envelope always take precedence.'
            : label(nudge ? 'nudgeSmallSample' : renewalEvaluation ? 'renewalExplanation' : retry ? 'retryExplanation' : 'blindExplanation')}
      </p>
      <ProductChangeProposalLink state={detail.evaluation.state} result={detail.evaluation.result} locale={locale} />
      {detail.capability !== null ? (
        <div className={primitives.surfaceCard}>
          <h3>{detail.capability.title}</h3>
          <p>
            {locale === 'zh' ? '所需输入' : 'Required inputs'}: {detail.capability.applicability.requiredInputs.join(' · ')}
          </p>
          <p>
            {locale === 'zh' ? '适用条件' : 'Conditions'}:{' '}
            {detail.capability.applicability.conditions.join(' · ') || (locale === 'zh' ? '按输入契约检查' : 'Checked against the input contract')}
          </p>
          <p>
            {locale === 'zh' ? '不适用情形' : 'Exclusions'}:{' '}
            {detail.capability.applicability.exclusions.join(' · ') || (locale === 'zh' ? '无额外声明' : 'None declared')}
          </p>
          <p>
            {locale === 'zh'
              ? '启用本地执行；每次任务按所选来源检查数据用途。远程模型调用需单独授权并计费。'
              : 'Enable local execution; each task checks data use for selected sources. Remote calls require separate permission and incur costs.'}
          </p>
          <CapabilityActivation capability={detail.capability} evaluationId={detail.evaluation.evaluationId} busy={busy} mutate={mutate} locale={locale} />
        </div>
      ) : null}
      <p>
        {label('sampleDenominator')
          .replace('{training}', String(detail.evaluation.unitCounts.training))
          .replace('{verification}', String(detail.evaluation.unitCounts.verification))
          .replace('{unknown}', String(detail.evaluation.unitCounts.unavailableOutput))}
      </p>
      <p>
        {label('validUntil')}: {new Date(detail.evaluation.validUntilMs).toLocaleString()} ·{' '}
        {label('costBasis')
          .replace('{attempts}', String(detail.evaluation.usage.attempts))
          .replace('{input}', String(detail.evaluation.usage.knownInputTokens))
          .replace('{output}', String(detail.evaluation.usage.knownOutputTokens))
          .replace('{unknown}', String(detail.evaluation.usage.unknownUsage))}
      </p>
      <p>
        {label('previousEvaluation')}:{' '}
        {detail.evaluation.baselineCandidateId === null ? label('baselinePolicy') : <code>{detail.evaluation.baselineCandidateId}</code>}
      </p>
      {candidate && baseline ? (
        <div className={styles.policyDiff}>
          <h3>{label('policyDiff')}</h3>
          <dl>
            <div>
              <dt>{label('diffContext')}</dt>
              <dd>
                {evolutionPolicyValueText(baseline.context.route, locale)} / {evolutionPolicyValueText(baseline.context.weightMode, locale)} /{' '}
                {baseline.context.optionalBudgetPercent}% → {evolutionPolicyValueText(candidate.context.route, locale)} /{' '}
                {evolutionPolicyValueText(candidate.context.weightMode, locale)} / {candidate.context.optionalBudgetPercent}%
              </dd>
            </div>
            <div>
              <dt>{label('diffGuidance')}</dt>
              <dd>
                <pre>{baseline.cognition.guidanceText || label('unavailable')}</pre> → <pre>{candidate.cognition.guidanceText || label('unavailable')}</pre>
              </dd>
            </div>
            <div>
              <dt>{label('diffRetry')}</dt>
              <dd>
                {baseline.cognition.maxRetryRounds ?? label('unavailable')} → {candidate.cognition.maxRetryRounds ?? label('unavailable')}
              </dd>
            </div>
            <div>
              <dt>{label('diffLlm')}</dt>
              <dd>
                {baseline.llm.profileRef ?? label('unavailable')} → {candidate.llm.profileRef ?? label('unavailable')}
              </dd>
            </div>
            <div>
              <dt>{label('diffNudge')}</dt>
              <dd>
                {evolutionPolicyValueText(baseline.nudge.mode, locale)} → {evolutionPolicyValueText(candidate.nudge.mode, locale)}
              </dd>
            </div>
          </dl>
        </div>
      ) : null}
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
        <div role="alert">
          <p>
            {label('shadowFailed')}: {evolutionReasonText(shadowFailureCode, locale)}
          </p>
          <details>
            <summary>{locale === 'zh' ? '技术原因' : 'Technical reason'}</summary>
            <code>{shadowFailureCode}</code>
          </details>
        </div>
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
      {previousUnits === null ? null : (
        <button type="button" onClick={previousUnits}>
          {label('previous')}
        </button>
      )}
      {selectedState !== 'PASS' ||
      detail.evaluation.validUntilMs <= Date.now() ||
      (detail.evaluation.target === 'CONTEXT_SELECTION_V1' && (candidateBudget === null || detail.evaluation.baselineBudgetPercent === null)) ||
      (delivery && candidateDelivery?.state !== 'ENABLED') ||
      (detail.evaluation.target === 'SAPILUME_LLM_ROUTE_V1'
        ? candidateRouteProfile === null
        : detail.evaluation.target !== 'CONTEXT_SELECTION_V1' && !nudge && !delivery && candidateCognition === null) ||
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
          ) : delivery && candidateDelivery?.state === 'ENABLED' ? (
            <p>
              {locale === 'zh' ? '交付策略' : 'Delivery policy'}:{' '}
              {baselineDelivery?.state === 'ENABLED'
                ? `${baselineDelivery.cadence} / ${baselineDelivery.expressionDepth}`
                : locale === 'zh'
                  ? '未由用户启用'
                  : 'Not enabled by the user'}
              {' → '}
              {candidateDelivery.cadence} / {candidateDelivery.expressionDepth}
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
            disabled={busy || !overview.canLearn || overview.policy.activeEvaluationId === detail.evaluation.evaluationId}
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
          disabled={busy || !overview.canLearn}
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

function CapabilityActivation({
  capability,
  evaluationId,
  busy,
  mutate,
  locale,
}: {
  capability: NonNullable<EvolutionEvaluationDetailResponse['capability']>;
  evaluationId: string;
  busy: boolean;
  mutate: Mutate;
  locale: Locale;
}) {
  const recovery = useCommandRecovery();
  return (
    <button
      type="button"
      disabled={busy || (!recovery.pending && !capability.canActivate)}
      onClick={() =>
        void mutate(() => {
          const candidateId = capability.candidateId;
          const input = {
            commandId: crypto.randomUUID(),
            evaluationId: evaluationId,
            expectedSlotRevision: capability.slotRevision,
            expectedUcChoiceRevision: capability.ucChoiceRevision,
          };
          return recovery.run(async () => {
            await capabilityClient.activate(candidateId, input);
          });
        })
      }
    >
      {recovery.pending
        ? locale === 'zh'
          ? '恢复上次提交结果'
          : 'Recover previous submission'
        : capability.active
          ? locale === 'zh'
            ? '已启用'
            : 'Enabled'
          : locale === 'zh'
            ? '启用此能力'
            : 'Enable this capability'}
    </button>
  );
}
