import { useEffect, useState } from 'react';
import { controlCenterClient } from '../../api/control-center-client';
import { commandErrorText } from '../../api/command-error';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { useInspector } from '../../inspector/InspectorProvider';
import { pathForRoute } from '../../app/route-registry';

type DirectAction = 'CORRECT' | 'FORGET' | 'CHANGE_SCOPE';
type RequestedScope = 'PROJECT' | 'PROJECT_AGENT' | 'USER_GLOBAL';
type CognitionCommandReceipt = Awaited<ReturnType<typeof controlCenterClient.submitCognitionCommand>>;
type ContextExplanation = Awaited<ReturnType<typeof controlCenterClient.contextPackExplanation>>;

const MAX_STATUS_POLLS = 20;

const CONTEXT_REASON_LABELS = {
  INCLUDED_SCOPE_MATCH: 'contextReasonIncludedScopeMatch',
  INCLUDED_TEMPORAL_MATCH: 'contextReasonIncludedTemporalMatch',
  INCLUDED_TASK_RELEVANT: 'contextReasonIncludedTaskRelevant',
  INCLUDED_USER_DIRECTIVE_PRIORITY: 'contextReasonIncludedDirectivePriority',
  EXCLUDED_SCOPE_MISMATCH: 'contextReasonExcludedScopeMismatch',
  EXCLUDED_NOT_YET_EFFECTIVE: 'contextReasonExcludedNotYetEffective',
  EXCLUDED_TEMPORALLY_EXPIRED: 'contextReasonExcludedTemporallyExpired',
  EXCLUDED_RETRACTED: 'contextReasonExcludedRetracted',
  EXCLUDED_DATA_INELIGIBLE: 'contextReasonExcludedDataIneligible',
  EXCLUDED_SOURCE_DELETED: 'contextReasonExcludedSourceDeleted',
  EXCLUDED_INFLUENCE_NOT_APPLICABLE: 'contextReasonExcludedInfluence',
  EXCLUDED_LOW_RELEVANCE: 'contextReasonExcludedLowRelevance',
  EXCLUDED_TRUNCATED_BY_BUDGET: 'contextReasonExcludedBudget',
  TYPE_CAP_APPLIED: 'contextReasonTypeCap',
  SCOPE_CEILING_APPLIED: 'contextReasonScopeCeiling',
  DUPLICATE_REINFORCED: 'contextReasonDuplicateReinforced',
  SOURCE_ROLE_LIMIT_APPLIED: 'contextReasonSourceRoleLimit',
  QUERY_TRUNCATED: 'contextReasonQueryTruncated',
} as const;

function waitForStatusPoll(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const complete = () => {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', complete);
      resolve();
    };
    const timeout = window.setTimeout(complete, delayMs);
    signal.addEventListener('abort', complete, { once: true });
  });
}

export function CognitionInspectorContent({ cognitionId }: { cognitionId: string }) {
  const { openInspector } = useInspector();
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const projectId = session?.userControl.defaultProjectId ?? null;
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof controlCenterClient.cognitionDetail>> | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [action, setAction] = useState<DirectAction | null>(null);
  const [correction, setCorrection] = useState('');
  const [requestedScope, setRequestedScope] = useState<RequestedScope>('PROJECT');
  const [scopeAgentRegistrationId, setScopeAgentRegistrationId] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown | null>(null);
  const [actionResult, setActionResult] = useState<CognitionCommandReceipt | null>(null);
  const [contextExplanation, setContextExplanation] = useState<ContextExplanation | null>(null);
  const [contextExplanationError, setContextExplanationError] = useState<unknown | null>(null);
  const [contextExplanationLoading, setContextExplanationLoading] = useState(false);
  const [pendingCommand, setPendingCommand] = useState<{
    readonly action: DirectAction;
    readonly idempotencyKey: string;
    readonly operationId: string;
  } | null>(null);
  const [withdrawn, setWithdrawn] = useState(false);
  const scopeAgents = session?.agents ?? [];
  const selectedScopeAgentIsAvailable = scopeAgents.some(
    (agent) => agent.agentRegistrationId === scopeAgentRegistrationId,
  );
  const processing = actionResult?.outcome === 'PROCESSING' && pendingCommand !== null;

  useEffect(() => {
    if (projectId === null) return;
    let active = true;
    const controller = new AbortController();
    setDetail(null);
    setError(null);
    setWithdrawn(false);
    void controlCenterClient.cognitionDetail(cognitionId, projectId, controller.signal).then(
      (next) => active && setDetail(next),
      (failure) => active && !controller.signal.aborted && setError(failure),
    );
    return () => {
      active = false;
      controller.abort();
    };
  }, [cognitionId, projectId, refresh]);

  const closeAction = () => {
    if (actionBusy) return;
    setAction(null);
    setActionError(null);
    setPendingCommand(null);
  };

  const applyFinalResult = (result: CognitionCommandReceipt, completedAction: DirectAction) => {
    setActionResult(result);
    setPendingCommand(null);
    if (
      result.finalResult === 'SAVED' ||
      result.finalResult === 'SAVED_WITH_LIMITS' ||
      result.finalResult === 'NO_CHANGE'
    ) {
      if (completedAction === 'FORGET') {
        setWithdrawn(true);
      } else {
        setRefresh((value) => value + 1);
      }
      setAction(null);
    }
  };

  useEffect(() => {
    if (projectId === null || pendingCommand === null || actionResult?.outcome !== 'PROCESSING') return;
    const controller = new AbortController();
    let active = true;
    void (async () => {
      for (let attempt = 0; attempt < MAX_STATUS_POLLS && !controller.signal.aborted; attempt += 1) {
        await waitForStatusPoll(Math.min(250 * 2 ** Math.min(attempt, 3), 2_000), controller.signal);
        if (controller.signal.aborted) return;
        try {
          const status = await controlCenterClient.cognitionCommandStatus(
            pendingCommand.operationId,
            projectId,
            controller.signal,
          );
          if (!active || status.outcome === 'PROCESSING') continue;
          applyFinalResult(status, pendingCommand.action);
          return;
        } catch (failure) {
          if (controller.signal.aborted || !active) return;
          setActionError(() => failure);
          setPendingCommand(null);
          return;
        }
      }
      if (active) setPendingCommand(null);
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [actionResult?.outcome, pendingCommand, projectId]);

  const submitAction = async () => {
    if (projectId === null || action === null) return;
    const commandText =
      action === 'CORRECT'
        ? correction.trim()
        : action === 'FORGET'
          ? t('cognitionForgetCommandText', locale)
          : t('cognitionScopeCommandText', locale);
    if (commandText.length === 0) return;
    const idempotencyKey = `cognition-${crypto.randomUUID()}`;
    setActionBusy(true);
    setActionError(null);
    try {
      const result = await controlCenterClient.submitCognitionCommand({
        operation: action,
        commandText,
        projectId,
        cognitionId,
        ...(action === 'CHANGE_SCOPE'
          ? {
              requestedScope,
              ...(requestedScope === 'PROJECT_AGENT' ? { scopeAgentRegistrationId } : {}),
              ...(requestedScope === 'USER_GLOBAL' ? { scopeConfirmation: true as const } : {}),
            }
          : {}),
        idempotencyKey,
      });
      if (result.outcome === 'PROCESSING') {
        setActionResult(result);
        setPendingCommand({ action, idempotencyKey, operationId: result.operationId });
      } else {
        applyFinalResult(result, action);
      }
    } catch (failure) {
      setActionError(() => failure);
    } finally {
      setActionBusy(false);
    }
  };

  const loadContextExplanation = async () => {
    if (projectId === null || detail?.contextPackId === null || detail === null) return;
    setContextExplanationLoading(true);
    setContextExplanationError(null);
    try {
      setContextExplanation(await controlCenterClient.contextPackExplanation(
        detail.contextPackId,
        projectId,
        detail.cognitionId,
        detail.cognitiveRevisionId,
      ));
    } catch (failure) {
      setContextExplanationError(() => failure);
    } finally {
      setContextExplanationLoading(false);
    }
  };

  if (projectId === null) return <p>{t('cognitionProjectRequired', locale)}</p>;
  if (withdrawn) return <p role="status">{t('cognitionForgotten', locale)}</p>;
  if (error !== null) return <p role="alert">{commandErrorText(error, locale)}</p>;
  if (detail === null) return <p>{t('cognitionLoading', locale)}</p>;
  return (
    <div className={inspector.stack}>
      <p>{detail.statement}</p>
      <dl className={inspector.factList}>
        <dt>{t('detailType', locale)}</dt><dd>{detail.type}</dd>
        <dt>{t('detailScope', locale)}</dt><dd>{detail.effectiveScope}</dd>
        <dt>{t('detailInfluence', locale)}</dt><dd>{detail.allowedInfluence.join(', ')}</dd>
        <dt>{t('detailSources', locale)}</dt><dd>{detail.sourceIds.length}</dd>
      </dl>
      <section className={inspector.stack}>
        <h3>{t('cognitionProvenance', locale)}</h3>
        <p>{t('cognitionProvenanceSummary', locale).replace('{count}', String(detail.evidenceRefs.length))}</p>
        <button
          type="button"
          onClick={(event) => openInspector(
            { kind: 'cognition-operation', id: detail.createdByOperationId },
            event.currentTarget,
            pathForRoute('workshop'),
          )}
        >
          {t('cognitionOpenWorkshopOperation', locale)}
        </button>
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
                {t('contextExplanationEvaluatedAt', locale)}：
                {new Date(contextExplanation.evaluatedAtMs).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')}
              </p>
              <p>{t('contextExplanationTurn', locale)}：{contextExplanation.nativeTurnId}</p>
              <p>{t('contextExplanationPack', locale)}：{contextExplanation.packIdentity}</p>
              {contextExplanation.status === 'HISTORICAL_DECISION_UNAVAILABLE' ? (
                <p>{t('contextExplanationUnavailable', locale)}</p>
              ) : (
                <>
                  {contextExplanation.status === 'ON_DEMAND' ? (
                    <p>{t('contextExplanationOnDemand', locale)}</p>
                  ) : null}
                  {contextExplanation.decisions.map((decision) => (
                    <div key={decision.cognitiveRevisionId ?? 'query'}>
                      <strong>{decision.outcome === 'INCLUDED' ? t('contextExplanationIncluded', locale) : t('contextExplanationExcluded', locale)}</strong>
                      <p>{decision.reasonCodes.map((code) => t(CONTEXT_REASON_LABELS[code], locale)).join(' · ')}</p>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </section>
      )}
      <div className={inspector.actionRow} aria-label={t('cognitionActionsLabel', locale)}>
        <button type="button" disabled={processing} onClick={() => setAction('CORRECT')}>{t('cognitionCorrect', locale)}</button>
        <button type="button" disabled={processing} onClick={() => setAction('CHANGE_SCOPE')}>{t('cognitionChangeScope', locale)}</button>
        <button type="button" disabled={processing} onClick={() => setAction('FORGET')}>{t('cognitionForget', locale)}</button>
      </div>
      {actionResult === null ? null : (
        <p role="status">
          {actionResult.outcome === 'PROCESSING'
            ? t('cognitionActionProcessing', locale)
            : actionResult.finalResult === 'SAVED' ||
                actionResult.finalResult === 'SAVED_WITH_LIMITS' ||
                actionResult.finalResult === 'NO_CHANGE'
              ? t('cognitionActionSaved', locale)
              : (actionResult.userAction?.[locale] ?? t('cognitionActionNotApplied', locale))}
        </p>
      )}
      <Dialog
        open={action !== null}
        title={
          action === 'CORRECT'
            ? t('cognitionCorrectTitle', locale)
            : action === 'CHANGE_SCOPE'
              ? t('cognitionScopeTitle', locale)
              : t('cognitionForgetTitle', locale)
        }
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
        ) : action === 'CHANGE_SCOPE' ? (
          <fieldset className={inspector.dialogForm}>
            <legend>{t('cognitionScopePrompt', locale)}</legend>
            <label>
              <input
                type="radio"
                name="cognition-scope"
                checked={requestedScope === 'PROJECT'}
                onChange={() => setRequestedScope('PROJECT')}
              />
              {t('cognitionScopeProject', locale)}
            </label>
            <label>
              <input
                type="radio"
                name="cognition-scope"
                checked={requestedScope === 'PROJECT_AGENT'}
                disabled={scopeAgents.length === 0}
                onChange={() => {
                  setRequestedScope('PROJECT_AGENT');
                  setScopeAgentRegistrationId((current) =>
                    scopeAgents.some((agent) => agent.agentRegistrationId === current)
                      ? current
                      : (scopeAgents[0]?.agentRegistrationId ?? ''),
                  );
                }}
              />
              {t('cognitionScopeProjectAgent', locale)}
            </label>
            {scopeAgents.length === 0 ? (
              <p>{t('cognitionScopeNoAgents', locale)}</p>
            ) : requestedScope !== 'PROJECT_AGENT' ? null : (
              <label>
                <span>{t('cognitionScopeAgentLabel', locale)}</span>
                <select
                  value={scopeAgentRegistrationId}
                  onChange={(event) => setScopeAgentRegistrationId(event.target.value)}
                >
                  {scopeAgents.map((agent) => (
                    <option key={agent.agentRegistrationId} value={agent.agentRegistrationId}>
                      {agent.displayName}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <input
                type="radio"
                name="cognition-scope"
                checked={requestedScope === 'USER_GLOBAL'}
                onChange={() => setRequestedScope('USER_GLOBAL')}
              />
              {t('cognitionScopeUserGlobal', locale)}
            </label>
          </fieldset>
        ) : (
          <p>{t('cognitionForgetConfirm', locale)}</p>
        )}
        {actionError === null ? null : <p role="alert">{commandErrorText(actionError, locale)}</p>}
        <div className={inspector.dialogActions}>
          <button
            type="button"
            className="primary"
            disabled={
              actionBusy || processing ||
              (action === 'CORRECT' && correction.trim().length === 0) ||
              (action === 'CHANGE_SCOPE' &&
                requestedScope === 'PROJECT_AGENT' &&
                !selectedScopeAgentIsAvailable)
            }
            onClick={() => void submitAction()}
          >
            {action === 'FORGET' ? t('cognitionForgetConfirmButton', locale) : t('cognitionActionConfirm', locale)}
          </button>
          <button type="button" disabled={actionBusy} onClick={closeAction}>{t('cognitionActionCancel', locale)}</button>
        </div>
      </Dialog>
    </div>
  );
}
