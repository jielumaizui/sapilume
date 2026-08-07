import { useEffect, useState } from 'react';
import { controlCenterClient } from '../../api/control-center-client';
import { commandErrorText } from '../../api/command-error';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';

type DirectAction = 'CORRECT' | 'FORGET' | 'CHANGE_SCOPE';
type RequestedScope = 'PROJECT' | 'PROJECT_AGENT' | 'USER_GLOBAL';

export function CognitionInspectorContent({ cognitionId }: { cognitionId: string }) {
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
  const [actionResult, setActionResult] = useState<Awaited<ReturnType<typeof controlCenterClient.submitCognitionCommand>> | null>(null);
  const [withdrawn, setWithdrawn] = useState(false);
  const scopeAgents = session?.agents ?? [];
  const selectedScopeAgentIsAvailable = scopeAgents.some(
    (agent) => agent.agentRegistrationId === scopeAgentRegistrationId,
  );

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
  };

  const submitAction = async () => {
    if (projectId === null || action === null) return;
    const commandText =
      action === 'CORRECT'
        ? correction.trim()
        : action === 'FORGET'
          ? t('cognitionForgetCommandText', locale)
          : t('cognitionScopeCommandText', locale);
    if (commandText.length === 0) return;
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
            }
          : {}),
        idempotencyKey: `cognition-${crypto.randomUUID()}`,
      });
      setActionResult(result);
      if (
        result.outcome === 'FINAL' &&
        (result.finalResult === 'SAVED' ||
          result.finalResult === 'SAVED_WITH_LIMITS' ||
          result.finalResult === 'NO_CHANGE')
      ) {
        if (action === 'FORGET') {
          // A withdrawn cognition has no active detail by design. Keep the
          // successful receipt visible instead of reloading it as an error.
          setWithdrawn(true);
        } else {
          setRefresh((value) => value + 1);
        }
        setAction(null);
      }
    } catch (failure) {
      setActionError(() => failure);
    } finally {
      setActionBusy(false);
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
      <div className={inspector.actionRow} aria-label={t('cognitionActionsLabel', locale)}>
        <button type="button" onClick={() => setAction('CORRECT')}>{t('cognitionCorrect', locale)}</button>
        <button type="button" onClick={() => setAction('CHANGE_SCOPE')}>{t('cognitionChangeScope', locale)}</button>
        <button type="button" onClick={() => setAction('FORGET')}>{t('cognitionForget', locale)}</button>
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
              actionBusy ||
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
