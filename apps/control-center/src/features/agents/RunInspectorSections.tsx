import type { AgentRunDeletionPreviewResponse, AgentRunDetailResponse, AgentRunFeedbackResponse } from '@sapilume/core/control-center/agent-runtime-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import primitives from '../../components/primitives.module.css';
import { translateAgent as t } from '../../i18n/agents';
import { RunContextExplanation } from './RunContextExplanation';
import styles from './agents.module.css';
import { runContextStateText, runHandoffText, runRequestKindText } from './run-presentation';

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
                <dt>{fact.kind}</dt>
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

export function RunFeedbackSection({
  exposures,
  feedbackOpen,
  feedbackText,
  feedbackTarget,
  feedbackResult,
  feedbackError,
  saving,
  locale,
  onOpen,
  onCancel,
  onTargetChange,
  onTextChange,
  onSave,
}: {
  readonly exposures: readonly RunExposure[];
  readonly feedbackOpen: boolean;
  readonly feedbackText: string;
  readonly feedbackTarget: string | null;
  readonly feedbackResult: AgentRunFeedbackResponse | null;
  readonly feedbackError: unknown | null;
  readonly saving: boolean;
  readonly locale: Locale;
  readonly onOpen: () => void;
  readonly onCancel: () => void;
  readonly onTargetChange: (value: string | null) => void;
  readonly onTextChange: (value: string) => void;
  readonly onSave: () => void;
}) {
  return (
    <section>
      <p className={primitives.eyebrow}>{t('agentRunFeedback', locale)}</p>
      <p>{t('agentRunFeedbackBoundary', locale)}</p>
      {feedbackResult === null ? null : (
        <p role="status">
          {t(feedbackResult.state === 'ACTIVE' ? 'agentRunFeedbackSaved' : 'agentRunFeedbackDeleted', locale)} · {feedbackResult.sourceId}
        </p>
      )}
      {feedbackError === null ? null : <p role="alert">{commandErrorText(feedbackError, locale)}</p>}
      {feedbackOpen ? (
        <div className={inspector.dialogForm}>
          <label htmlFor="run-feedback-target">{t('agentRunFeedbackTarget', locale)}</label>
          <select
            id="run-feedback-target"
            value={feedbackTarget ?? ''}
            disabled={saving}
            onChange={(event) => onTargetChange(event.target.value === '' ? null : event.target.value)}
          >
            <option value="">{t('agentRunFeedbackWholeRun', locale)}</option>
            {exposures.map((exposure) => (
              <option key={exposure.exposureId} value={exposure.exposureId}>
                #{exposure.attemptNo} · {runRequestKindText(exposure.requestKind, locale)}
              </option>
            ))}
          </select>
          <label htmlFor="run-feedback-text">{t('agentRunFeedbackText', locale)}</label>
          <textarea
            id="run-feedback-text"
            value={feedbackText}
            maxLength={8_000}
            disabled={saving}
            placeholder={t('agentRunFeedbackPlaceholder', locale)}
            onChange={(event) => onTextChange(event.target.value)}
          />
          <div className={inspector.actionRow}>
            <button type="button" disabled={saving} onClick={onCancel}>
              {t('agentRunFeedbackCancel', locale)}
            </button>
            <button type="button" disabled={saving || [...feedbackText].length < 1 || [...feedbackText].length > 4_000} onClick={onSave}>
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
