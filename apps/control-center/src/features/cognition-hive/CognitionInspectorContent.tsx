import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cognitionCommandPayload,
  cognitionCommandResume,
  forgetCognitionCommand,
  type ResumableCognitionCommand,
  rememberCognitionCommand,
} from '../../api/cognition-command-resume';
import { commandErrorText, commandWasDefinitelyRejected } from '../../api/command-error';
import { contextClient } from '../../api/context-client';
import { hiveClient } from '../../api/hive-client';
import { ApiCommandError } from '../../api/transport';
import { workshopClient } from '../../api/workshop-client';
import { pathForRoute } from '../../app/route-paths';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { COGNITION_ACTION_STRINGS as actionText } from '../../i18n/cognition-actions';
import { CONTEXT_REASON_LABELS } from '../../i18n/context-evidence';
import { COGNITION_FRESHNESS_LABELS, QUALITY_FINDING_LABELS } from '../../i18n/cognition-quality';
import { evolutionText } from '../../i18n/evolution';
import { useInspector } from '../../inspector/InspectorProvider';
import { useSession } from '../../session/SessionProvider';
import { sessionCacheRevision } from '../../session/session-state';
import { observeDurableOperation } from '../durable-operation-observation';
import { JudgmentStandardEditor } from '../cognition-workshop/JudgmentStandardEditor';
import { ContextEvidenceLinks } from './ContextEvidenceLinks';
import { JudgmentStandardDetails } from '../cognition/JudgmentStandardDetails';

type DirectAction = 'CORRECT' | 'FORGET';
type CognitionCommandReceipt = Awaited<ReturnType<typeof workshopClient.submitCognitionCommand>>;
type ContextExplanation = Awaited<ReturnType<typeof contextClient.contextPackExplanation>>;

function isReplayConflict(error: unknown): boolean {
  return error instanceof ApiCommandError && error.status === 409 && error.code === 'COGNITION_COMMAND_IDEMPOTENCY_CONFLICT';
}

export function CognitionInspectorContent({ cognitionId }: { cognitionId: string }) {
  const { openInspector } = useInspector();
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const cacheRevision = sessionCacheRevision(session, 'hive');
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof hiveClient.cognitionDetail>> | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [action, setAction] = useState<DirectAction | null>(null);
  const [correction, setCorrection] = useState('');
  const [useForEvolution, setUseForEvolution] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown | null>(null);
  const [actionResult, setActionResult] = useState<{ readonly receipt: CognitionCommandReceipt; readonly originalOnly: boolean } | null>(null);
  const [contextExplanation, setContextExplanation] = useState<ContextExplanation | null>(null);
  const [contextExplanationError, setContextExplanationError] = useState<unknown | null>(null);
  const [contextExplanationLoading, setContextExplanationLoading] = useState(false);
  const [pendingCommand, setPendingCommand] = useState<{
    readonly command: ResumableCognitionCommand;
    readonly receiptOnly?: boolean;
  } | null>(null);
  const [reconfirmationCommand, setReconfirmationCommand] = useState<ResumableCognitionCommand | null>(null);
  const [observationCycle, setObservationCycle] = useState(0);
  const [observation, setObservation] = useState<
    { readonly kind: 'IDLE' | 'POLLING' } | { readonly kind: 'PAUSED'; readonly reason: 'PAGE_HIDDEN' | 'AUTOMATIC_WINDOW_EXHAUSTED' }
  >({ kind: 'IDLE' });
  const [withdrawn, setWithdrawn] = useState(false);
  const processing = pendingCommand !== null;
  const actionLifetime = useRef<AbortController | null>(null);
  const detailLifetime = useRef<AbortController | null>(null);

  // Navigation and access changes cancel interaction; ordinary content refreshes preserve its draft.
  useEffect(() => {
    const controller = new AbortController();
    actionLifetime.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    void refresh;
    void cacheRevision;
    let active = true;
    const controller = new AbortController();
    detailLifetime.current = controller;
    setDetail(null);
    setError(null);
    setWithdrawn(false);
    setContextExplanation(null);
    setContextExplanationError(null);
    setContextExplanationLoading(false);
    void hiveClient.cognitionDetail(cognitionId, controller.signal).then(
      (next) => active && setDetail(next),
      (failure) => active && !controller.signal.aborted && setError(failure),
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [cacheRevision, cognitionId, refresh]);

  const closeAction = () => {
    if (reconfirmationCommand !== null) forgetCognitionCommand(cognitionId, reconfirmationCommand.idempotencyKey);
    setReconfirmationCommand(null);
    setAction(null);
    setActionError(null);
    setUseForEvolution(false);
  };
  const applyFinalResult = useCallback(
    (result: CognitionCommandReceipt, completedCommand: ResumableCognitionCommand, originalOnly = false) => {
      setActionResult({ receipt: result, originalOnly });
      setActionError(null);
      setReconfirmationCommand(null);
      forgetCognitionCommand(cognitionId, completedCommand.idempotencyKey);
      setPendingCommand(null);
      setObservation({ kind: 'IDLE' });
      if (originalOnly || result.finalResult === 'CONFLICT_RETRY_REQUIRED') {
        setRefresh((value) => value + 1);
        return;
      }
      if (result.finalResult === 'SAVED' || result.finalResult === 'SAVED_WITH_LIMITS' || result.finalResult === 'NO_CHANGE') {
        if (completedCommand.action === 'FORGET') setWithdrawn(true);
        else setRefresh((value) => value + 1);
        setAction(null);
        setUseForEvolution(false);
      }
    },
    [cognitionId],
  );
  const applyRejection = useCallback(
    (failure: unknown, rejectedCommand: ResumableCognitionCommand): boolean => {
      if (isReplayConflict(failure)) {
        setPendingCommand({ command: rejectedCommand, receiptOnly: true });
        return true;
      }
      if (!commandWasDefinitelyRejected(failure)) return false;
      forgetCognitionCommand(cognitionId, rejectedCommand.idempotencyKey);
      setPendingCommand(null);
      return true;
    },
    [cognitionId],
  );

  useEffect(() => {
    if (detail === null || pendingCommand !== null || actionBusy || session === null) return;
    const resume = cognitionCommandResume(cognitionId, session.sessionId);
    if (resume === null) return;
    const { command } = resume;
    if (detail.judgmentStandard !== null && command.action === 'CORRECT') {
      forgetCognitionCommand(cognitionId, command.idempotencyKey);
      return;
    }
    setAction(command.action);
    if (command.action === 'CORRECT') {
      setCorrection(command.commandText);
      setUseForEvolution(command.useForEvolution === true);
    }
    if (resume.kind === 'RECONFIRM') {
      setReconfirmationCommand(command);
      return;
    }
    setReconfirmationCommand(null);
    setPendingCommand({ command });
  }, [actionBusy, cognitionId, detail, pendingCommand, session]);

  useEffect(() => {
    void observationCycle;
    if (pendingCommand === null || actionBusy) return undefined;
    const controller = new AbortController();
    let active = true;
    setObservation({ kind: 'POLLING' });
    void (async () => {
      const result = await observeDurableOperation<CognitionCommandReceipt>({
        signal: controller.signal,
        readReceipt: async (signal) => {
          try {
            return await workshopClient.cognitionCommandReceipt(pendingCommand.command.idempotencyKey, signal);
          } catch (error) {
            if (!(error instanceof ApiCommandError && error.status === 404)) throw error;
            signal.throwIfAborted();
            if (pendingCommand.receiptOnly) throw error;
            return workshopClient.submitCognitionCommand(cognitionCommandPayload(pendingCommand.command), signal);
          }
        },
        rejectWhen: (failure) =>
          !(pendingCommand.receiptOnly && failure instanceof ApiCommandError && failure.status === 404) && commandWasDefinitelyRejected(failure),
        onTransientError: (failure) => active && setActionError(failure),
      });
      if (!active) return;
      if (result.kind === 'FINAL') {
        applyFinalResult(result.receipt, pendingCommand.command, pendingCommand.receiptOnly);
      } else if (result.kind === 'REJECTED') {
        setActionError(result.error);
        applyRejection(result.error, pendingCommand.command);
      } else if (result.kind === 'PAUSED') {
        setObservation(result);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [actionBusy, applyRejection, applyFinalResult, observationCycle, pendingCommand]);

  useEffect(() => {
    if (pendingCommand === null || observation.kind !== 'PAUSED' || observation.reason !== 'PAGE_HIDDEN') {
      return undefined;
    }
    const resumeWhenVisible = () => {
      if (document.visibilityState !== 'hidden') setObservationCycle((value) => value + 1);
    };
    document.addEventListener('visibilitychange', resumeWhenVisible);
    return () => document.removeEventListener('visibilitychange', resumeWhenVisible);
  }, [observation, pendingCommand]);

  const submitAction = async () => {
    if (action === null || detail === null || session === null) return;
    const lifetime = actionLifetime.current;
    if (lifetime === null || lifetime.signal.aborted) return;
    const commandText = action === 'CORRECT' ? correction.trim() : actionText.cognitionForgetCommandText[locale];
    if (commandText.length === 0) return;
    setActionBusy(true);
    setActionError(null);
    setActionResult(null);
    const command: ResumableCognitionCommand = {
      action,
      commandText,
      cognitionId,
      expectedRevisionId: detail.cognitiveRevisionId,
      idempotencyKey: `cognition-${crypto.randomUUID()}`,
      sessionId: session.sessionId,
      useForEvolution: action === 'CORRECT' && useForEvolution,
    };
    setReconfirmationCommand(null);
    rememberCognitionCommand(command);
    setPendingCommand({ command });
    try {
      const result = await workshopClient.submitCognitionCommand(cognitionCommandPayload(command), lifetime.signal);
      if (lifetime.signal.aborted) {
        if (result.outcome === 'FINAL') forgetCognitionCommand(cognitionId, command.idempotencyKey);
        return;
      }
      if (result.outcome === 'PROCESSING') {
        setActionResult({ receipt: result, originalOnly: false });
      } else {
        applyFinalResult(result, command);
      }
    } catch (failure) {
      if (lifetime.signal.aborted) return;
      setActionError(failure);
      applyRejection(failure, command);
    } finally {
      if (!lifetime.signal.aborted) setActionBusy(false);
    }
  };

  const loadContextExplanation = async () => {
    if (detail?.contextPackId === null || detail === null) return;
    const lifetime = detailLifetime.current;
    if (lifetime === null || lifetime.signal.aborted) return;
    setContextExplanationLoading(true);
    setContextExplanationError(null);
    try {
      const explanation = await contextClient.contextPackExplanation(detail.contextPackId, detail.cognitionId, lifetime.signal);
      if (!lifetime.signal.aborted) setContextExplanation(explanation);
    } catch (failure) {
      if (!lifetime.signal.aborted) setContextExplanationError(failure);
    } finally {
      if (!lifetime.signal.aborted) setContextExplanationLoading(false);
    }
  };

  if (withdrawn) return <p role="status">{actionText.cognitionForgotten[locale]}</p>;
  if (error !== null) return <p role="alert">{commandErrorText(error, locale)}</p>;
  if (detail === null) return <p>{t('cognitionLoading', locale)}</p>;
  return (
    <div className={inspector.stack}>
      <p>{detail.statement}</p>
      <dl className={inspector.factList}>
        <dt>{t('detailType', locale)}</dt>
        <dd>{detail.type}</dd>
        <dt>Applicability</dt>
        <dd>{detail.applicability.summary}</dd>
        <dt>{t('detailInfluence', locale)}</dt>
        <dd>{detail.allowedInfluence.join(', ')}</dd>
        <dt>Provenance</dt>
        <dd>{detail.provenanceHealth}</dd>
        <dt>{locale === 'zh' ? '新鲜度' : 'Freshness'}</dt>
        <dd>
          {COGNITION_FRESHNESS_LABELS[detail.quality.freshness][locale]} · {detail.quality.findingCount}
        </dd>
        <dt>{t('detailSources', locale)}</dt>
        <dd>{detail.sourceIds.length}</dd>
      </dl>
      {detail.quality.findings.length === 0 ? null : (
        <section className={inspector.stack}>
          <h3>{locale === 'zh' ? '质量发现' : 'Quality findings'}</h3>
          <ul>
            {detail.quality.findings.map((finding) => (
              <li key={`${finding.findingKey}:${finding.version}`}>
                {QUALITY_FINDING_LABELS[finding.kind][locale]} · v{finding.version}
              </li>
            ))}
          </ul>
          {detail.quality.findingsTruncated ? <p>{locale === 'zh' ? '其余发现请在 Workshop 查看。' : 'See Workshop for the remaining findings.'}</p> : null}
        </section>
      )}
      <section className={inspector.stack}>
        <h3>{t('cognitionProvenance', locale)}</h3>
        <p>
          {t(detail.createdByOperationId === null ? 'cognitionPortableProvenanceSummary' : 'cognitionProvenanceSummary', locale).replace(
            '{count}',
            String(detail.evidenceRefs.length),
          )}
        </p>
        {detail.createdByOperationId === null ? null : (
          <button
            type="button"
            onClick={(event) => openInspector({ kind: 'cognition-operation', id: detail.createdByOperationId! }, event.currentTarget, pathForRoute('workshop'))}
          >
            {t('cognitionOpenWorkshopOperation', locale)}
          </button>
        )}
      </section>
      {detail.contextPackId === null ? null : (
        <section className={inspector.stack}>
          <button type="button" disabled={contextExplanationLoading} onClick={() => void loadContextExplanation()}>
            {t('contextExplanationShow', locale)}
          </button>
          {contextExplanationLoading ? <p>{t('contextExplanationLoading', locale)}</p> : null}
          {contextExplanationError === null ? null : <p role="alert">{commandErrorText(contextExplanationError, locale)}</p>}
          {contextExplanation === null ? null : (
            <div className={inspector.stack}>
              <p>
                {t('contextExplanationEvaluatedAt', locale)}：{new Date(contextExplanation.evaluatedAtMs).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')}
              </p>
              <p>
                {contextExplanation.consumerKind === 'AGENT_RUN' ? (
                  <>
                    {t('contextExplanationTurn', locale)}：{contextExplanation.nativeTurnId}
                  </>
                ) : locale === 'zh' ? (
                  'Workshop 问题分析'
                ) : (
                  'Workshop problem analysis'
                )}
              </p>
              {contextExplanation.status === 'HISTORICAL_DECISION_UNAVAILABLE' ? (
                <p>{t('contextExplanationUnavailable', locale)}</p>
              ) : contextExplanation.selectedDecision === null ? null : (
                <div key={contextExplanation.selectedDecision.cognitiveRevisionId ?? 'query'}>
                  <strong>
                    {contextExplanation.selectedDecision.outcome === 'INCLUDED'
                      ? t('contextExplanationIncluded', locale)
                      : t('contextExplanationExcluded', locale)}
                  </strong>
                  <p>{contextExplanation.selectedDecision.reasonCodes.map((code) => t(CONTEXT_REASON_LABELS[code], locale)).join(' · ')}</p>
                  {contextExplanation.selectedDecision.item === null ? null : (
                    <ContextEvidenceLinks item={contextExplanation.selectedDecision.item} locale={locale} />
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}
      {detail.judgmentStandard === null ? null : (
        <>
          <JudgmentStandardDetails standard={detail.judgmentStandard} locale={locale} />
          <JudgmentStandardEditor
            locale={locale}
            initial={detail.judgmentStandard}
            onSaved={() => {
              setDetail(null);
              setRefresh((value) => value + 1);
            }}
          />
        </>
      )}
      <div className={inspector.actionRow} aria-label={actionText.cognitionActionsLabel[locale]}>
        {detail.judgmentStandard === null ? (
          <button type="button" disabled={processing} onClick={() => setAction('CORRECT')}>
            {actionText.cognitionCorrect[locale]}
          </button>
        ) : null}
        <button type="button" disabled={processing} onClick={() => setAction('FORGET')}>
          {actionText.cognitionForget[locale]}
        </button>
      </div>
      {actionResult === null ? null : (
        <p role="status">
          {actionResult.originalOnly ? <>{actionText.cognitionOriginalReceipt[locale]} </> : null}
          {actionResult.receipt.outcome === 'PROCESSING'
            ? actionText.cognitionActionProcessing[locale]
            : actionResult.receipt.finalResult === 'SAVED' ||
                actionResult.receipt.finalResult === 'SAVED_WITH_LIMITS' ||
                actionResult.receipt.finalResult === 'NO_CHANGE'
              ? actionText[actionResult.originalOnly ? 'cognitionOriginalCompleted' : 'cognitionActionSaved'][locale]
              : (actionResult.receipt.userAction?.[locale] ?? actionText.cognitionActionNotApplied[locale])}
        </p>
      )}
      {observation.kind !== 'PAUSED' ? null : (
        <div role="status" className={inspector.stack}>
          <p>{actionText[observation.reason === 'PAGE_HIDDEN' ? 'cognitionObservationPausedHidden' : 'cognitionObservationPausedManual'][locale]}</p>
          {observation.reason !== 'AUTOMATIC_WINDOW_EXHAUSTED' ? null : (
            <button
              type="button"
              onClick={() => {
                setActionError(null);
                setObservationCycle((value) => value + 1);
              }}
            >
              {actionText.cognitionObservationRecheck[locale]}
            </button>
          )}
        </div>
      )}
      <Dialog
        open={action !== null}
        title={action === 'CORRECT' ? actionText.cognitionCorrectTitle[locale] : actionText.cognitionForgetTitle[locale]}
        closeLabel={t('dialogClose', locale)}
        closeDisabled={actionBusy}
        onClose={closeAction}
      >
        {reconfirmationCommand === null ? null : <p role="status">{actionText.cognitionActionReconfirmationRequired[locale]}</p>}
        {action === 'CORRECT' ? (
          <div className={inspector.dialogForm}>
            <label className={inspector.dialogForm}>
              <span>{actionText.cognitionCorrectionLabel[locale]}</span>
              <textarea
                value={correction}
                onChange={(event) => setCorrection(event.target.value)}
                placeholder={actionText.cognitionCorrectionPlaceholder[locale]}
                maxLength={2000}
                rows={5}
              />
            </label>
            <label>
              <input type="checkbox" checked={useForEvolution} onChange={(event) => setUseForEvolution(event.target.checked)} />
              {evolutionText('correctionUseForEvolution', locale)}
            </label>
          </div>
        ) : (
          <p>{actionText.cognitionForgetConfirm[locale]}</p>
        )}
        {actionError === null ? null : (
          <p role="alert">
            {isReplayConflict(actionError)
              ? actionText.cognitionReplayConflict[locale]
              : commandErrorText(actionError, locale, { recovery: 'IDEMPOTENT_RECEIPT' })}
          </p>
        )}
        <div className={inspector.dialogActions}>
          <button
            type="button"
            className="primary"
            disabled={actionBusy || processing || (action === 'CORRECT' && correction.trim().length === 0)}
            onClick={() => void submitAction()}
          >
            {action === 'FORGET' ? actionText.cognitionForgetConfirmButton[locale] : actionText.cognitionActionConfirm[locale]}
          </button>
          <button type="button" disabled={actionBusy} onClick={closeAction}>
            {actionText.cognitionActionCancel[locale]}
          </button>
        </div>
      </Dialog>
    </div>
  );
}
