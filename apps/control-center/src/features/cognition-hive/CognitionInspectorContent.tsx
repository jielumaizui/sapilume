import { useCallback, useEffect, useState } from 'react';
import { contextClient } from '../../api/context-client';
import { hiveClient } from '../../api/hive-client';
import { workshopClient } from '../../api/workshop-client';
import {
  forgetCognitionCommand,
  rememberCognitionCommand,
  resumableCognitionCommand,
  type ResumableCognitionCommand,
} from '../../api/cognition-command-resume';
import { commandErrorText, commandWasDefinitelyRejected } from '../../api/command-error';
import { ApiCommandError } from '../../api/transport';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { COGNITION_FRESHNESS_LABELS, QUALITY_FINDING_LABELS } from '../../i18n/cognition-quality';
import { useSession } from '../../session/SessionProvider';
import { useInspector } from '../../inspector/InspectorProvider';
import { pathForRoute } from '../../app/route-paths';
import { observeDurableOperation } from '../durable-operation-observation';
import { ContextEvidenceLinks } from './ContextEvidenceLinks';

type DirectAction = 'CORRECT' | 'FORGET';
type CognitionCommandReceipt = Awaited<ReturnType<typeof workshopClient.submitCognitionCommand>>;
type ContextExplanation = Awaited<ReturnType<typeof contextClient.contextPackExplanation>>;

const CONTEXT_REASON_LABELS = {
  INCLUDED_APPLICABILITY_MATCH: 'contextReasonIncludedScopeMatch',
  INCLUDED_TEMPORAL_MATCH: 'contextReasonIncludedTemporalMatch',
  INCLUDED_TASK_RELEVANT: 'contextReasonIncludedTaskRelevant',
  INCLUDED_USER_DIRECTIVE_PRIORITY: 'contextReasonIncludedDirectivePriority',
  EXCLUDED_APPLICABILITY_MISMATCH: 'contextReasonExcludedScopeMismatch',
  EXCLUDED_NOT_YET_EFFECTIVE: 'contextReasonExcludedNotYetEffective',
  EXCLUDED_TEMPORALLY_EXPIRED: 'contextReasonExcludedTemporallyExpired',
  EXCLUDED_RETRACTED: 'contextReasonExcludedRetracted',
  EXCLUDED_DATA_INELIGIBLE: 'contextReasonExcludedDataIneligible',
  EXCLUDED_SOURCE_DELETED: 'contextReasonExcludedSourceDeleted',
  EXCLUDED_INFLUENCE_NOT_APPLICABLE: 'contextReasonExcludedInfluence',
  EXCLUDED_LOW_RELEVANCE: 'contextReasonExcludedLowRelevance',
  EXCLUDED_TRUNCATED_BY_BUDGET: 'contextReasonExcludedBudget',
  TYPE_CAP_APPLIED: 'contextReasonTypeCap',
  DUPLICATE_REINFORCED: 'contextReasonDuplicateReinforced',
  SOURCE_ROLE_LIMIT_APPLIED: 'contextReasonSourceRoleLimit',
  QUERY_TRUNCATED: 'contextReasonQueryTruncated',
} as const;

export function CognitionInspectorContent({ cognitionId }: { cognitionId: string }) {
  const { openInspector } = useInspector();
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof hiveClient.cognitionDetail>> | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [action, setAction] = useState<DirectAction | null>(null);
  const [correction, setCorrection] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown | null>(null);
  const [actionResult, setActionResult] = useState<CognitionCommandReceipt | null>(null);
  const [contextExplanation, setContextExplanation] = useState<ContextExplanation | null>(null);
  const [contextExplanationError, setContextExplanationError] = useState<unknown | null>(null);
  const [contextExplanationLoading, setContextExplanationLoading] = useState(false);
  const [pendingCommand, setPendingCommand] = useState<{
    readonly command: ResumableCognitionCommand;
  } | null>(null);
  const [observationCycle, setObservationCycle] = useState(0);
  const [observation, setObservation] = useState<
    { readonly kind: 'IDLE' | 'POLLING' } | { readonly kind: 'PAUSED'; readonly reason: 'PAGE_HIDDEN' | 'AUTOMATIC_WINDOW_EXHAUSTED' }
  >({ kind: 'IDLE' });
  const [withdrawn, setWithdrawn] = useState(false);
  const processing = pendingCommand !== null;

  useEffect(() => {
    void refresh;
    let active = true;
    const controller = new AbortController();
    setDetail(null);
    setError(null);
    setWithdrawn(false);
    void hiveClient.cognitionDetail(cognitionId, controller.signal).then(
      (next) => active && setDetail(next),
      (failure) => active && !controller.signal.aborted && setError(failure),
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [cognitionId, refresh]);

  const closeAction = () => {
    if (actionBusy) return;
    setAction(null);
    setActionError(null);
  };
  const applyFinalResult = useCallback(
    (result: CognitionCommandReceipt, completedCommand: ResumableCognitionCommand) => {
      setActionResult(result);
      setActionError(null);
      forgetCognitionCommand(cognitionId, completedCommand.idempotencyKey);
      setPendingCommand(null);
      if (result.finalResult === 'SAVED' || result.finalResult === 'SAVED_WITH_LIMITS' || result.finalResult === 'NO_CHANGE') {
        if (completedCommand.action === 'FORGET') setWithdrawn(true);
        else setRefresh((value) => value + 1);
        setAction(null);
      }
    },
    [cognitionId],
  );
  const applyDefiniteRejection = useCallback(
    (failure: unknown, rejectedCommand: ResumableCognitionCommand): boolean => {
      if (!commandWasDefinitelyRejected(failure)) return false;
      forgetCognitionCommand(cognitionId, rejectedCommand.idempotencyKey);
      setPendingCommand(null);
      return true;
    },
    [cognitionId],
  );

  useEffect(() => {
    if (detail === null || pendingCommand !== null || actionBusy) return;
    const command = resumableCognitionCommand(cognitionId);
    if (command === null) return;
    setAction(command.action);
    if (command.action === 'CORRECT') setCorrection(command.commandText);
    setPendingCommand({ command });
  }, [actionBusy, cognitionId, detail, pendingCommand]);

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
            const command = pendingCommand.command;
            return workshopClient.submitCognitionCommand({
              operation: command.action,
              commandText: command.commandText,
              cognitionId: command.cognitionId,
              expectedRevisionId: command.expectedRevisionId,
              idempotencyKey: command.idempotencyKey,
            });
          }
        },
        rejectWhen: commandWasDefinitelyRejected,
        onTransientError: (failure) => active && setActionError(failure),
      });
      if (!active) return;
      if (result.kind === 'FINAL') {
        applyFinalResult(result.receipt, pendingCommand.command);
      } else if (result.kind === 'REJECTED') {
        setActionError(result.error);
        applyDefiniteRejection(result.error, pendingCommand.command);
      } else if (result.kind === 'PAUSED') {
        setObservation(result);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [actionBusy, applyDefiniteRejection, applyFinalResult, observationCycle, pendingCommand]);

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
    if (action === null || detail === null) return;
    const commandText = action === 'CORRECT' ? correction.trim() : t('cognitionForgetCommandText', locale);
    if (commandText.length === 0) return;
    setActionBusy(true);
    setActionError(null);
    const command: ResumableCognitionCommand = {
      action,
      commandText,
      cognitionId,
      expectedRevisionId: detail.cognitiveRevisionId,
      idempotencyKey: `cognition-${crypto.randomUUID()}`,
    };
    rememberCognitionCommand(command);
    setPendingCommand({ command });
    try {
      const result = await workshopClient.submitCognitionCommand({
        operation: command.action,
        commandText: command.commandText,
        cognitionId: command.cognitionId,
        expectedRevisionId: command.expectedRevisionId,
        idempotencyKey: command.idempotencyKey,
      });
      if (result.outcome === 'PROCESSING') {
        setActionResult(result);
      } else {
        applyFinalResult(result, command);
      }
    } catch (failure) {
      setActionError(failure);
      applyDefiniteRejection(failure, command);
    } finally {
      setActionBusy(false);
    }
  };

  const loadContextExplanation = async () => {
    if (detail?.contextPackId === null || detail === null) return;
    setContextExplanationLoading(true);
    setContextExplanationError(null);
    try {
      setContextExplanation(await contextClient.contextPackExplanation(detail.contextPackId, detail.cognitionId));
    } catch (failure) {
      setContextExplanationError(failure);
    } finally {
      setContextExplanationLoading(false);
    }
  };

  if (withdrawn) return <p role="status">{t('cognitionForgotten', locale)}</p>;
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
                {t('contextExplanationTurn', locale)}：{contextExplanation.nativeTurnId}
              </p>
              {contextExplanation.status === 'HISTORICAL_DECISION_UNAVAILABLE' ? (
                <p>{t('contextExplanationUnavailable', locale)}</p>
              ) : (
                contextExplanation.decisions.map((decision) => (
                  <div key={decision.cognitiveRevisionId ?? 'query'}>
                    <strong>{decision.outcome === 'INCLUDED' ? t('contextExplanationIncluded', locale) : t('contextExplanationExcluded', locale)}</strong>
                    <p>{decision.reasonCodes.map((code) => t(CONTEXT_REASON_LABELS[code], locale)).join(' · ')}</p>
                    {decision.item === null ? null : <ContextEvidenceLinks item={decision.item} locale={locale} />}
                  </div>
                ))
              )}
            </div>
          )}
        </section>
      )}
      <div className={inspector.actionRow} aria-label={t('cognitionActionsLabel', locale)}>
        <button type="button" disabled={processing} onClick={() => setAction('CORRECT')}>
          {t('cognitionCorrect', locale)}
        </button>
        <button type="button" disabled={processing} onClick={() => setAction('FORGET')}>
          {t('cognitionForget', locale)}
        </button>
      </div>
      {actionResult === null ? null : (
        <p role="status">
          {actionResult.outcome === 'PROCESSING'
            ? t('cognitionActionProcessing', locale)
            : actionResult.finalResult === 'SAVED' || actionResult.finalResult === 'SAVED_WITH_LIMITS' || actionResult.finalResult === 'NO_CHANGE'
              ? t('cognitionActionSaved', locale)
              : (actionResult.userAction?.[locale] ?? t('cognitionActionNotApplied', locale))}
        </p>
      )}
      {observation.kind !== 'PAUSED' ? null : (
        <div role="status" className={inspector.stack}>
          <p>{t(observation.reason === 'PAGE_HIDDEN' ? 'cognitionObservationPausedHidden' : 'cognitionObservationPausedManual', locale)}</p>
          {observation.reason !== 'AUTOMATIC_WINDOW_EXHAUSTED' ? null : (
            <button
              type="button"
              onClick={() => {
                setActionError(null);
                setObservationCycle((value) => value + 1);
              }}
            >
              {t('cognitionObservationRecheck', locale)}
            </button>
          )}
        </div>
      )}
      <Dialog
        open={action !== null}
        title={action === 'CORRECT' ? t('cognitionCorrectTitle', locale) : t('cognitionForgetTitle', locale)}
        closeLabel={t('dialogClose', locale)}
        onClose={closeAction}
      >
        {action === 'CORRECT' ? (
          <label className={inspector.dialogForm}>
            <span>{t('cognitionCorrectionLabel', locale)}</span>
            <textarea
              value={correction}
              onChange={(event) => setCorrection(event.target.value)}
              placeholder={t('cognitionCorrectionPlaceholder', locale)}
              maxLength={2000}
              rows={5}
            />
          </label>
        ) : (
          <p>{t('cognitionForgetConfirm', locale)}</p>
        )}
        {actionError === null ? null : <p role="alert">{commandErrorText(actionError, locale)}</p>}
        <div className={inspector.dialogActions}>
          <button
            type="button"
            className="primary"
            disabled={actionBusy || processing || (action === 'CORRECT' && correction.trim().length === 0)}
            onClick={() => void submitAction()}
          >
            {action === 'FORGET' ? t('cognitionForgetConfirmButton', locale) : t('cognitionActionConfirm', locale)}
          </button>
          <button type="button" disabled={actionBusy} onClick={closeAction}>
            {t('cognitionActionCancel', locale)}
          </button>
        </div>
      </Dialog>
    </div>
  );
}
