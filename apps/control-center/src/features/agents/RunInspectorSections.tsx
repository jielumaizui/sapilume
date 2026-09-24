import type {
  AgentRunDeletionPreviewResponse,
  AgentRunDetailResponse,
  AgentRunFeedbackResponse,
  AgentRunsResponse,
  TaskOutcomeFeedbackV1,
} from '@sapilume/core/control-center/agent-runtime-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import primitives from '../../components/primitives.module.css';
import { translateAgent as t } from '../../i18n/agents';
import { RunContextExplanation } from './RunContextExplanation';
import styles from './agents.module.css';
import { runContextStateText, runFactKindText, runHandoffText, runRequestKindText } from './run-presentation';

type RunFact = AgentRunDetailResponse['facts'][number];
type RunExposure = AgentRunDetailResponse['exposures'][number];

function localText(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en;
}

export function RunContextAttemptsSection({
  runId,
  exposures,
  selectedExposure,
  locale,
  onSelect,
}: {
  readonly runId: string;
  readonly exposures: readonly RunExposure[];
  readonly selectedExposure: RunExposure | null;
  readonly locale: Locale;
  readonly onSelect: (exposureId: string) => void;
}) {
  return (
    <section id="run-context-attempts">
      <p className={primitives.eyebrow}>{t('agentRunContextAttempts', locale)}</p>
      {exposures.length === 0 ? (
        <p>{t('agentRunNoContext', locale)}</p>
      ) : (
        <>
          <ul className={styles.runExposureList}>
            {exposures.map((exposure) => (
              <li id={`run-context-attempt-${exposure.exposureId}`} key={exposure.exposureId}>
                <button type="button" aria-pressed={exposure.exposureId === selectedExposure?.exposureId} onClick={() => onSelect(exposure.exposureId)}>
                  #{exposure.attemptNo} · {runRequestKindText(exposure.requestKind, locale)}
                </button>
                <small>{runContextStateText(exposure, locale)}</small>
              </li>
            ))}
          </ul>
          {selectedExposure === null ? null : (
            <div className={inspector.stack}>
              <p>{runContextStateText(selectedExposure, locale)}</p>
              <p>{runHandoffText(selectedExposure.handoff, locale)}</p>
              {selectedExposure.contextPackIdentity === null ? null : <p>{selectedExposure.contextPackIdentity}</p>}
              {selectedExposure.contextPackIdentity !== null && selectedExposure.contextPackId === null ? (
                <p>
                  {localText(
                    locale,
                    '已过期：冻结 Pack 内容已按保留策略清理；下方历史版本引用仍保持原值，不替换为当前版本。',
                    'Expired: frozen Pack content was removed by retention; ' +
                      'historical revision references below remain exact and are not replaced with current versions.',
                  )}
                </p>
              ) : null}
              {selectedExposure.contextPackId === null ? null : (
                <RunContextExplanation
                  key={selectedExposure.contextPackId}
                  runId={runId}
                  packId={selectedExposure.contextPackId}
                  locale={locale}
                  actionLabel={localText(locale, '查看精确 Context 依据', 'View exact Context basis')}
                />
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function RunFactsSection({
  facts,
  nextCursor,
  loading,
  error,
  locale,
  onOpen,
  onLoadMore,
}: {
  readonly facts: readonly RunFact[];
  readonly nextCursor: string | null;
  readonly loading: boolean;
  readonly error: unknown | null;
  readonly locale: Locale;
  readonly onOpen: (fact: RunFact, trigger: HTMLButtonElement) => void;
  readonly onLoadMore: () => void;
}) {
  return (
    <section>
      <p className={primitives.eyebrow}>{t('agentRunFacts', locale)}</p>
      {facts.some((fact) => fact.kind === 'SOURCE_TURN' || fact.kind === 'SOURCE_RESULT') ? null : (
        <p>{localText(locale, '未采集此轮次的来源内容。', 'Source content for this turn was not collected.')}</p>
      )}
      {facts.length === 0 ? (
        <p>{t('agentRunNoFacts', locale)}</p>
      ) : (
        <dl className={inspector.factList}>
          {facts.map((fact) => {
            const canOpen = (fact.sourceId !== null && fact.evidenceSpanId !== null) || fact.cognitionId !== null;
            return (
              <div key={fact.linkId}>
                <dt>{runFactKindText(fact.kind, locale)}</dt>
                <dd>
                  {fact.cognitiveRevisionId ?? fact.sourceRevisionId ?? fact.nativeTurnId ?? fact.linkId}
                  {canOpen ? (
                    <button type="button" onClick={(event) => onOpen(fact, event.currentTarget)}>
                      {fact.cognitionId === null
                        ? localText(locale, '打开精确来源证据', 'Open exact Source evidence')
                        : localText(locale, '打开当前认知', 'Open current Cognition')}
                    </button>
                  ) : null}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      {nextCursor === null ? null : (
        <button type="button" disabled={loading} onClick={onLoadMore}>
          {t('agentRunLoadMoreFacts', locale)}
        </button>
      )}
    </section>
  );
}

export type RunFeedbackDraft =
  | { readonly kind: 'PLAIN'; readonly exposureId: string | null; readonly text: string }
  | { readonly kind: 'TYPED'; readonly feedback: Omit<TaskOutcomeFeedbackV1, 'feedbackId'> };

export interface RunFeedbackFormState {
  readonly mode: 'TYPED' | 'PLAIN';
  readonly exposureId: string | null;
  readonly note: string;
  readonly runIds: readonly string[];
  readonly helpfulness: TaskOutcomeFeedbackV1['contextHelpfulness'];
  readonly outcome: TaskOutcomeFeedbackV1['taskOutcome'];
  readonly reasons: TaskOutcomeFeedbackV1['reasonCodes'];
  readonly judgments: TaskOutcomeFeedbackV1['itemJudgments'];
}

export function RunFeedbackSection({
  runId,
  form,
  onFormChange,
  exposures,
  facts,
  runOptions,
  feedbackOpen,
  feedbackResult,
  feedbackError,
  saving,
  locale,
  onOpen,
  onCancel,
  onSave,
  onInspectSource,
  onInspectJudgment,
}: {
  readonly runId: string;
  readonly form: RunFeedbackFormState;
  readonly onFormChange: (form: RunFeedbackFormState) => void;
  readonly exposures: readonly RunExposure[];
  readonly facts: readonly RunFact[];
  readonly runOptions: AgentRunsResponse['items'];
  readonly feedbackOpen: boolean;
  readonly feedbackResult: AgentRunFeedbackResponse | null;
  readonly feedbackError: unknown | null;
  readonly saving: boolean;
  readonly locale: Locale;
  readonly onOpen: () => void;
  readonly onCancel: () => void;
  readonly onSave: (draft: RunFeedbackDraft) => void;
  readonly onInspectSource: (sourceId: string, evidenceSpanId: string, trigger: HTMLButtonElement) => void;
  readonly onInspectJudgment: (cognitionId: string, trigger: HTMLButtonElement) => void;
}) {
  const { mode, exposureId, note, runIds, helpfulness, outcome, reasons, judgments } = form;
  const update = (change: Partial<RunFeedbackFormState>) => onFormChange({ ...form, ...change });
  const reasonChoices = ['MISSING_CONTEXT', 'IRRELEVANT_CONTEXT', 'WRONG_INFORMATION', 'TOO_LONG', 'TOO_SLOW', 'OTHER'] as const;
  const helpfulnessLabels = {
    HELPFUL: 'agentRunFeedbackHelpful',
    NOT_HELPFUL: 'agentRunFeedbackNotHelpful',
    HARMFUL: 'agentRunFeedbackHarmful',
    UNSURE: 'agentRunFeedbackUnsure',
  } as const;
  const outcomeLabels = {
    ACHIEVED: 'agentRunFeedbackAchieved',
    PARTIAL: 'agentRunFeedbackPartial',
    NOT_ACHIEVED: 'agentRunFeedbackNotAchieved',
    UNKNOWN: 'agentRunFeedbackUnknown',
  } as const;
  const reasonLabels = {
    MISSING_CONTEXT: 'agentRunFeedbackMissingContext',
    IRRELEVANT_CONTEXT: 'agentRunFeedbackIrrelevantContext',
    WRONG_INFORMATION: 'agentRunFeedbackWrongInformation',
    TOO_LONG: 'agentRunFeedbackTooLong',
    TOO_SLOW: 'agentRunFeedbackTooSlow',
    OTHER: 'agentRunFeedbackOther',
  } as const;
  const itemOptions = facts.flatMap((fact) => {
    if (fact.kind !== 'CONTEXT_COGNITION' || fact.cognitiveRevisionId === null) return [];
    const exposure = exposures.find((entry) => entry.exposureId === fact.exposureId);
    return exposure?.contextPackId === null || exposure?.contextPackId === undefined
      ? []
      : [{ packId: exposure.contextPackId, cognitiveRevisionId: fact.cognitiveRevisionId, attemptNo: exposure.attemptNo }];
  });
  const typedFeedback: Omit<TaskOutcomeFeedbackV1, 'feedbackId'> = {
    kind: 'TaskOutcomeFeedbackV1',
    runIds: [...runIds],
    primaryExposureId: exposureId,
    contextHelpfulness: helpfulness,
    taskOutcome: outcome,
    reasonCodes: [...reasons],
    itemJudgments: [...judgments],
    note,
    reportedBy: 'USER',
  };
  const noteLength = [...note].length;
  const typedSize = new TextEncoder().encode(JSON.stringify({ ...typedFeedback, feedbackId: '00000000-0000-4000-8000-000000000000' })).byteLength;
  const canSave =
    mode === 'PLAIN'
      ? noteLength >= 1 && noteLength <= 4_000
      : noteLength <= 1_000 &&
        typedSize <= 8_192 &&
        runIds.length <= 20 &&
        (noteLength > 0 || helpfulness !== null || outcome !== null || reasons.length > 0 || judgments.length > 0);
  return (
    <section>
      <p className={primitives.eyebrow}>{t('agentRunFeedback', locale)}</p>
      <p>{t('agentRunFeedbackBoundary', locale)}</p>
      {feedbackResult === null ? null : (
        <div role="status">
          <p>
            {t(feedbackResult.state === 'ACTIVE' ? 'agentRunFeedbackSaved' : 'agentRunFeedbackDeleted', locale)} · {feedbackResult.sourceId}
          </p>
          {feedbackResult.judgmentReference === undefined ? null : (
            <p>
              {t(feedbackResult.judgmentAttribution === undefined ? 'agentRunFeedbackReferenceOnly' : 'agentRunFeedbackJudgmentLinked', locale)} ·{' '}
              {feedbackResult.judgmentReference.targetNormativeText}
            </p>
          )}
          <button type="button" onClick={(event) => onInspectSource(feedbackResult.sourceId, feedbackResult.evidenceSpanId, event.currentTarget)}>
            {t('agentRunFeedbackOpenSource', locale)}
          </button>
          {feedbackResult.judgmentReference === undefined ? null : (
            <button type="button" onClick={(event) => onInspectJudgment(feedbackResult.judgmentReference!.targetCognitionId, event.currentTarget)}>
              {t('agentRunFeedbackOpenStandard', locale)}
            </button>
          )}
        </div>
      )}
      {feedbackError === null ? null : <p role="alert">{commandErrorText(feedbackError, locale)}</p>}
      {feedbackOpen ? (
        <div className={inspector.dialogForm}>
          <label htmlFor="run-feedback-mode">{t('agentRunFeedbackMode', locale)}</label>
          <select id="run-feedback-mode" value={mode} disabled={saving} onChange={(event) => update({ mode: event.target.value as 'TYPED' | 'PLAIN' })}>
            <option value="TYPED">{t('agentRunFeedbackOutcomeMode', locale)}</option>
            <option value="PLAIN">{t('agentRunFeedbackPlainMode', locale)}</option>
          </select>
          <label htmlFor="run-feedback-target">{t('agentRunFeedbackTarget', locale)}</label>
          <select
            id="run-feedback-target"
            value={exposureId ?? ''}
            disabled={saving}
            onChange={(event) => update({ exposureId: event.target.value === '' ? null : event.target.value })}
          >
            <option value="">{t('agentRunFeedbackWholeRun', locale)}</option>
            {exposures.map((exposure) => (
              <option key={exposure.exposureId} value={exposure.exposureId}>
                #{exposure.attemptNo} · {runRequestKindText(exposure.requestKind, locale)}
              </option>
            ))}
          </select>
          {mode === 'TYPED' ? (
            <>
              <fieldset>
                <legend>{t('agentRunFeedbackRuns', locale)}</legend>
                {[{ runId, createdAtMs: 0 }, ...runOptions.filter((candidate) => candidate.runId !== runId)].map((candidate) => (
                  <label key={candidate.runId}>
                    <input
                      type="checkbox"
                      checked={runIds.includes(candidate.runId)}
                      disabled={saving || candidate.runId === runId || (!runIds.includes(candidate.runId) && runIds.length >= 20)}
                      onChange={(event) =>
                        update({ runIds: event.target.checked ? [...runIds, candidate.runId] : runIds.filter((id) => id !== candidate.runId) })
                      }
                    />
                    {candidate.runId === runId ? t('agentRunFeedbackCurrentRun', locale) : candidate.runId}
                  </label>
                ))}
              </fieldset>
              <label htmlFor="run-feedback-helpfulness">{t('agentRunFeedbackHelpfulness', locale)}</label>
              <select
                id="run-feedback-helpfulness"
                value={helpfulness ?? ''}
                disabled={saving}
                onChange={(event) => update({ helpfulness: event.target.value === '' ? null : (event.target.value as NonNullable<typeof helpfulness>) })}
              >
                <option value="">{t('agentRunFeedbackUnselected', locale)}</option>
                {(['HELPFUL', 'NOT_HELPFUL', 'HARMFUL', 'UNSURE'] as const).map((value) => (
                  <option key={value} value={value}>
                    {t(helpfulnessLabels[value], locale)}
                  </option>
                ))}
              </select>
              <label htmlFor="run-feedback-outcome">{t('agentRunFeedbackTaskOutcome', locale)}</label>
              <select
                id="run-feedback-outcome"
                value={outcome ?? ''}
                disabled={saving}
                onChange={(event) => update({ outcome: event.target.value === '' ? null : (event.target.value as NonNullable<typeof outcome>) })}
              >
                <option value="">{t('agentRunFeedbackUnselected', locale)}</option>
                {(['ACHIEVED', 'PARTIAL', 'NOT_ACHIEVED', 'UNKNOWN'] as const).map((value) => (
                  <option key={value} value={value}>
                    {t(outcomeLabels[value], locale)}
                  </option>
                ))}
              </select>
              <fieldset>
                <legend>{t('agentRunFeedbackReasons', locale)}</legend>
                {reasonChoices.map((value) => (
                  <label key={value}>
                    <input
                      type="checkbox"
                      checked={reasons.includes(value)}
                      disabled={saving || (!reasons.includes(value) && reasons.length >= 3)}
                      onChange={(event) => update({ reasons: event.target.checked ? [...reasons, value] : reasons.filter((reason) => reason !== value) })}
                    />
                    {t(reasonLabels[value], locale)}
                  </label>
                ))}
              </fieldset>
              {itemOptions.length === 0 ? null : (
                <fieldset>
                  <legend>{t('agentRunFeedbackItems', locale)}</legend>
                  {itemOptions.map((item) => {
                    const existing = judgments.find((entry) => entry.packId === item.packId && entry.cognitiveRevisionId === item.cognitiveRevisionId);
                    return (
                      <label key={`${item.packId}:${item.cognitiveRevisionId}`}>
                        #{item.attemptNo} · {item.cognitiveRevisionId}
                        <select
                          value={existing?.judgment ?? ''}
                          disabled={saving || (existing === undefined && judgments.length >= 3)}
                          onChange={(event) =>
                            update({
                              judgments: [
                                ...judgments.filter((entry) => entry.packId !== item.packId || entry.cognitiveRevisionId !== item.cognitiveRevisionId),
                                ...(event.target.value === ''
                                  ? []
                                  : [
                                      {
                                        packId: item.packId,
                                        cognitiveRevisionId: item.cognitiveRevisionId,
                                        judgment: event.target.value as TaskOutcomeFeedbackV1['itemJudgments'][number]['judgment'],
                                      },
                                    ]),
                              ],
                            })
                          }
                        >
                          <option value="">{t('agentRunFeedbackUnselected', locale)}</option>
                          <option value="PROVIDED_IRRELEVANT">{t('agentRunFeedbackItemIrrelevant', locale)}</option>
                          <option value="CONTENT_INCORRECT">{t('agentRunFeedbackItemIncorrect', locale)}</option>
                        </select>
                      </label>
                    );
                  })}
                </fieldset>
              )}
            </>
          ) : null}
          <label htmlFor="run-feedback-text">{t('agentRunFeedbackText', locale)}</label>
          <textarea
            id="run-feedback-text"
            value={note}
            maxLength={8_000}
            disabled={saving}
            placeholder={t('agentRunFeedbackPlaceholder', locale)}
            onChange={(event) => update({ note: event.target.value })}
          />
          <div className={inspector.actionRow}>
            <button type="button" disabled={saving} onClick={onCancel}>
              {t('agentRunFeedbackCancel', locale)}
            </button>
            <button
              type="button"
              disabled={saving || !canSave}
              onClick={() => onSave(mode === 'PLAIN' ? { kind: 'PLAIN', exposureId, text: note } : { kind: 'TYPED', feedback: typedFeedback })}
            >
              {t(saving ? 'agentRunFeedbackSaving' : 'agentRunFeedbackSave', locale)}
            </button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={onOpen}>
          {t('agentRunRecordFeedback', locale)}
        </button>
      )}
    </section>
  );
}

export function RunDeletionSection({
  preview,
  deleting,
  error,
  locale,
  onPreview,
  onCancel,
  onConfirm,
}: {
  readonly preview: AgentRunDeletionPreviewResponse | null;
  readonly deleting: boolean;
  readonly error: unknown | null;
  readonly locale: Locale;
  readonly onPreview: () => void;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <>
      <section>
        <p className={primitives.eyebrow}>{t('agentRunDangerZone', locale)}</p>
        <p>{t('agentRunDeleteBoundary', locale)}</p>
        <button type="button" onClick={onPreview}>
          {t('agentRunPreviewDelete', locale)}
        </button>
        {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      </section>
      <Dialog
        open={preview !== null}
        title={t('agentRunDeleteTitle', locale)}
        closeLabel={t('agentRunDeleteCancel', locale)}
        closeDisabled={deleting}
        onClose={onCancel}
      >
        {preview === null ? null : (
          <>
            <p>{t('agentRunDeleteImpact', locale)}</p>
            <dl className={inspector.factList}>
              <div>
                <dt>{t('agentRunExposures', locale)}</dt>
                <dd>{preview.deleteExposureCount}</dd>
              </div>
              <div>
                <dt>{t('agentRunPacks', locale)}</dt>
                <dd>{preview.deletePackCount}</dd>
              </div>
              <div>
                <dt>{t('agentRunFactLinks', locale)}</dt>
                <dd>{preview.deleteFactLinkCount}</dd>
              </div>
              <div>
                <dt>{t('agentRunRetainedSources', locale)}</dt>
                <dd>{preview.retainedSourceCount}</dd>
              </div>
            </dl>
            <div className={inspector.dialogActions}>
              <button type="button" disabled={deleting} onClick={onCancel}>
                {t('agentRunDeleteCancel', locale)}
              </button>
              <button type="button" disabled={deleting} onClick={onConfirm}>
                {deleting ? t('agentRunDeleting', locale) : t('agentRunConfirmDelete', locale)}
              </button>
            </div>
          </>
        )}
      </Dialog>
    </>
  );
}
