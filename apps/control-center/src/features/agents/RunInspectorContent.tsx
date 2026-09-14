import type {
  AgentRunDeletionPreviewResponse,
  AgentRunDetailResponse,
  AgentRunFeedbackResponse,
  AgentRunStopResponse,
} from '@sapilume/core/control-center/agent-runtime-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useRef, useState } from 'react';
import { agentRuntimeClient } from '../../api/agent-runtime-client';
import { commandErrorText, commandWasDefinitelyRejected } from '../../api/command-error';
import { ApiCommandError } from '../../api/transport';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import primitives from '../../components/primitives.module.css';
import { translateAgent as t } from '../../i18n/agents';
import { useInspector } from '../../inspector/InspectorProvider';
import { RunSuggestionSection } from './RunSuggestionSection';

function dateTime(value: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value));
}

type RunSuggestion = NonNullable<AgentRunDetailResponse['suggestion']>;

export function RunInspectorContent({ runId, locale }: { runId: string; locale: Locale }) {
  const { closeInspector } = useInspector();
  const [detail, setDetail] = useState<AgentRunDetailResponse | null>(null);
  const [preview, setPreview] = useState<AgentRunDeletionPreviewResponse | null>(null);
  const [deleteCommandId, setDeleteCommandId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [loadingFacts, setLoadingFacts] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackText, setFeedbackText] = useState('');
  const [feedbackTarget, setFeedbackTarget] = useState<string | null>(null);
  const [feedbackAttempt, setFeedbackAttempt] = useState<{ commandId: string; exposureId: string | null; text: string } | null>(null);
  const [feedbackResult, setFeedbackResult] = useState<AgentRunFeedbackResponse | null>(null);
  const [feedbackError, setFeedbackError] = useState<unknown | null>(null);
  const [savingFeedback, setSavingFeedback] = useState(false);
  const [endAttempt, setEndAttempt] = useState<{ commandId: string; expectedRevision: number } | null>(null);
  const [ending, setEnding] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [stopResult, setStopResult] = useState<AgentRunStopResponse | null>(null);
  const [controlError, setControlError] = useState<unknown | null>(null);
  const [suggestionError, setSuggestionError] = useState<unknown | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const factsRequest = useRef<AbortController | null>(null);
  const refreshSequence = useRef(0);
  const activeRunId = useRef(runId);
  activeRunId.current = runId;

  useEffect(() => {
    const controller = new AbortController();
    refreshSequence.current += 1;
    factsRequest.current?.abort();
    setDetail(null);
    setPreview(null);
    setDeleteCommandId(null);
    setLoadingFacts(false);
    setFeedbackOpen(false);
    setFeedbackText('');
    setFeedbackTarget(null);
    setFeedbackAttempt(null);
    setFeedbackResult(null);
    setFeedbackError(null);
    setSavingFeedback(false);
    setEndAttempt(null);
    setEnding(false);
    setStopping(false);
    setDismissing(false);
    setStopResult(null);
    setControlError(null);
    setSuggestionError(null);
    setLoading(true);
    setError(null);
    void agentRuntimeClient
      .inspectRun(runId, controller.signal)
      .then(
        (result) => !controller.signal.aborted && setDetail(result),
        (failure) => !controller.signal.aborted && setError(failure),
      )
      .finally(() => !controller.signal.aborted && setLoading(false));
    return () => {
      controller.abort();
      factsRequest.current?.abort();
    };
  }, [runId]);

  const refreshDetail = async (requestedRunId: string) => {
    const sequence = ++refreshSequence.current;
    const refreshed = await agentRuntimeClient.inspectRun(requestedRunId);
    if (activeRunId.current !== requestedRunId || refreshSequence.current !== sequence) return;
    setDetail((current) => (current === null || current.run.runId !== requestedRunId || refreshed.run.revision < current.run.revision ? current : refreshed));
  };

  if (loading && detail === null) return <p role="status">{t('agentRunsLoading', locale)}</p>;
  if (detail === null) return <p role="alert">{error === null ? t('agentRunUnavailable', locale) : commandErrorText(error, locale)}</p>;

  const run = detail.run;
  const suggestion = detail.suggestion;
  const beginPreview = () => {
    const requestedRunId = run.runId;
    setError(null);
    void agentRuntimeClient.previewDeletion(requestedRunId, run.revision).then(
      (result) => {
        if (activeRunId.current !== requestedRunId) return;
        setDeleteCommandId(globalThis.crypto.randomUUID());
        setPreview(result);
      },
      async (failure) => {
        if (activeRunId.current !== requestedRunId) return;
        setError(failure);
        if (!(failure instanceof ApiCommandError && failure.code === 'AGENT_RUN_REVISION_CONFLICT')) return;
        try {
          await refreshDetail(requestedRunId);
          if (activeRunId.current === requestedRunId) setError(null);
        } catch (refreshFailure) {
          if (activeRunId.current === requestedRunId) setError(refreshFailure);
        }
      },
    );
  };
  const confirmDelete = () => {
    if (preview === null || deleteCommandId === null) return;
    setDeleting(true);
    setError(null);
    void agentRuntimeClient
      .deleteRun(run.runId, {
        commandId: deleteCommandId,
        expectedRunRevision: preview.runRevision,
        expectedDeletionGeneration: preview.deletionGeneration,
      })
      .then(() => {
        window.dispatchEvent(new Event('sapilume:agent-runs-changed'));
        closeInspector();
      }, setError)
      .finally(() => setDeleting(false));
  };
  const loadMoreFacts = () => {
    if (detail.nextFactCursor === null) return;
    factsRequest.current?.abort();
    const controller = new AbortController();
    factsRequest.current = controller;
    const requestedRunId = run.runId;
    setLoadingFacts(true);
    setError(null);
    void agentRuntimeClient
      .listRunFacts(requestedRunId, detail.nextFactCursor, controller.signal)
      .then(
        (page) => {
          if (controller.signal.aborted) return;
          setDetail((current) =>
            current === null || current.run.runId !== requestedRunId
              ? current
              : {
                  ...current,
                  facts: [...current.facts, ...page.facts.filter((fact) => !current.facts.some((existing) => existing.linkId === fact.linkId))],
                  nextFactCursor: page.nextCursor,
                },
          );
        },
        (failure) => !controller.signal.aborted && setError(failure),
      )
      .finally(() => !controller.signal.aborted && setLoadingFacts(false));
  };
  const openFeedback = () => {
    setFeedbackTarget(detail.exposures.at(-1)?.exposureId ?? null);
    setFeedbackAttempt(null);
    setFeedbackResult(null);
    setFeedbackOpen(true);
    setFeedbackError(null);
  };
  const saveFeedback = () => {
    const attempt =
      feedbackAttempt !== null && feedbackAttempt.exposureId === feedbackTarget && feedbackAttempt.text === feedbackText
        ? feedbackAttempt
        : { commandId: globalThis.crypto.randomUUID(), exposureId: feedbackTarget, text: feedbackText };
    setFeedbackAttempt(attempt);
    setSavingFeedback(true);
    setFeedbackError(null);
    void agentRuntimeClient
      .recordFeedback(run.runId, attempt)
      .then((result) => {
        setFeedbackResult(result);
        setFeedbackAttempt(null);
        setFeedbackText('');
        setFeedbackOpen(false);
        setDetail((current) => (current === null ? current : { ...current, run: { ...current.run, revision: result.runRevision } }));
        window.dispatchEvent(new Event('sapilume:agent-runs-changed'));
      }, setFeedbackError)
      .finally(() => setSavingFeedback(false));
  };
  const endCoordination = () => {
    const requestedRunId = run.runId;
    const attempt = endAttempt ?? { commandId: globalThis.crypto.randomUUID(), expectedRevision: run.revision };
    setEndAttempt(attempt);
    setEnding(true);
    setControlError(null);
    void agentRuntimeClient
      .endCoordination(requestedRunId, attempt)
      .then(
        async (result) => {
          if (activeRunId.current !== requestedRunId) return;
          setEndAttempt(null);
          setDetail((current) =>
            current === null || current.run.runId !== requestedRunId
              ? current
              : {
                  ...current,
                  run: {
                    ...current.run,
                    revision: Math.max(current.run.revision, result.runRevision),
                    state: 'ENDED',
                    closeReason: result.closeReason,
                  },
                  suggestion: null,
                },
          );
          window.dispatchEvent(new Event('sapilume:agent-runs-changed'));
          try {
            await refreshDetail(requestedRunId);
          } catch (failure) {
            if (activeRunId.current === requestedRunId) setControlError(failure);
          }
        },
        async (failure) => {
          if (activeRunId.current !== requestedRunId) return;
          if (commandWasDefinitelyRejected(failure)) setEndAttempt(null);
          setControlError(failure);
          if (!(failure instanceof ApiCommandError && failure.code === 'AGENT_RUN_REVISION_CONFLICT')) return;
          try {
            await refreshDetail(requestedRunId);
          } catch (refreshFailure) {
            if (activeRunId.current === requestedRunId) setControlError(refreshFailure);
          }
        },
      )
      .finally(() => {
        if (activeRunId.current === requestedRunId) setEnding(false);
      });
  };
  const stopExternalRun = () => {
    const requestedRunId = run.runId;
    setStopping(true);
    setControlError(null);
    void agentRuntimeClient
      .stopRun(requestedRunId)
      .then(
        async (result) => {
          if (activeRunId.current !== requestedRunId) return;
          setStopResult(result);
          try {
            await refreshDetail(requestedRunId);
          } catch (failure) {
            if (activeRunId.current === requestedRunId) setControlError(failure);
          }
        },
        (failure) => {
          if (activeRunId.current === requestedRunId) setControlError(failure);
        },
      )
      .finally(() => {
        if (activeRunId.current === requestedRunId) setStopping(false);
      });
  };
  const dismissSuggestion = (suggestion: RunSuggestion) => {
    const requestedRunId = run.runId;
    setDismissing(true);
    setSuggestionError(null);
    void agentRuntimeClient
      .dismissSuggestion(requestedRunId, suggestion.reason)
      .then(
        async (result) => {
          if (activeRunId.current !== requestedRunId) return;
          setDetail((current) =>
            current === null || current.run.runId !== requestedRunId
              ? current
              : {
                  ...current,
                  run: { ...current.run, revision: result.runRevision, dismissedReasons: result.dismissedReasons },
                  suggestion: null,
                },
          );
          window.dispatchEvent(new Event('sapilume:agent-runs-changed'));
          try {
            await refreshDetail(requestedRunId);
          } catch (failure) {
            if (activeRunId.current === requestedRunId) setSuggestionError(failure);
          }
        },
        (failure) => {
          if (activeRunId.current === requestedRunId) setSuggestionError(failure);
        },
      )
      .finally(() => {
        if (activeRunId.current === requestedRunId) setDismissing(false);
      });
  };
  return (
    <div className={inspector.stack}>
      {suggestion === null ? null : (
        <RunSuggestionSection
          key={`${run.runId}:${suggestion.reason}:${suggestion.targetPackId ?? ''}`}
          runId={run.runId}
          suggestion={suggestion}
          locale={locale}
          dismissing={dismissing}
          dismissalError={suggestionError}
          onDismiss={() => dismissSuggestion(suggestion)}
        />
      )}
      <section>
        <p className={primitives.eyebrow}>{t('agentRunControls', locale)}</p>
        <p>{t('agentRunControlsBoundary', locale)}</p>
        <div className={inspector.actionRow}>
          {run.state === 'OPEN' ? (
            <button type="button" disabled={ending} onClick={endCoordination}>
              {t(ending ? 'agentRunEndingCoordination' : 'agentRunEndCoordination', locale)}
            </button>
          ) : null}
          <button type="button" disabled={stopping} onClick={stopExternalRun}>
            {t(stopping ? 'agentRunStoppingExternal' : 'agentRunStopExternal', locale)}
          </button>
        </div>
        {run.state === 'ENDED' ? (
          <p role="status">
            {t('agentRunCoordinationEnded', locale)} · {run.closeReason}
          </p>
        ) : null}
        {stopResult === null ? null : (
          <p role="status">
            {t('agentRunStopUnsupported', locale)} · {stopResult.outcome}
          </p>
        )}
        {controlError === null ? null : <p role="alert">{commandErrorText(controlError, locale)}</p>}
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('agentRunIdentity', locale)}</p>
        <p>{t('agentRunTurnBounded', locale)}</p>
        <dl className={inspector.factList}>
          <div>
            <dt>{t('agentRunAgent', locale)}</dt>
            <dd>{run.agentRegistrationId}</dd>
          </div>
          <div>
            <dt>{t('agentRunCreated', locale)}</dt>
            <dd>{dateTime(run.createdAtMs, locale)}</dd>
          </div>
          <div>
            <dt>{t('agentRunState', locale)}</dt>
            <dd>{t(run.state === 'OPEN' ? 'agentRunOpen' : 'agentRunEnded', locale)}</dd>
          </div>
          <div>
            <dt>{t('agentRunObservability', locale)}</dt>
            <dd>{t(run.observability === 'OBSERVABLE' ? 'agentRunObservable' : 'agentRunUnobservable', locale)}</dd>
          </div>
        </dl>
      </section>
      <section id="run-context-attempts">
        <p className={primitives.eyebrow}>{t('agentRunContextAttempts', locale)}</p>
        {detail.exposures.length === 0 ? (
          <p>{t('agentRunNoContext', locale)}</p>
        ) : (
          <dl className={inspector.factList}>
            {detail.exposures.map((exposure) => (
              <div id={`run-context-attempt-${exposure.exposureId}`} key={exposure.exposureId}>
                <dt>
                  #{exposure.attemptNo} · {exposure.requestKind}
                </dt>
                <dd>
                  {exposure.outcome ?? exposure.status} · {exposure.handoff}
                  {exposure.contextPackIdentity === null ? '' : ` · ${exposure.contextPackIdentity}`}
                  {exposure.handoff === 'REPORTED' ? ` · ${t('agentRunHandoffCaveat', locale)}` : ''}
                </dd>
              </div>
            ))}
          </dl>
        )}
        {detail.nextFactCursor === null ? null : (
          <button type="button" disabled={loadingFacts} onClick={loadMoreFacts}>
            {t('agentRunLoadMoreFacts', locale)}
          </button>
        )}
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('agentRunFacts', locale)}</p>
        {detail.facts.length === 0 ? (
          <p>{t('agentRunNoFacts', locale)}</p>
        ) : (
          <dl className={inspector.factList}>
            {detail.facts.map((fact) => (
              <div key={fact.linkId}>
                <dt>{fact.kind}</dt>
                <dd>{fact.cognitiveRevisionId ?? fact.sourceRevisionId ?? fact.linkId}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>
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
              disabled={savingFeedback}
              onChange={(event) => setFeedbackTarget(event.target.value === '' ? null : event.target.value)}
            >
              <option value="">{t('agentRunFeedbackWholeRun', locale)}</option>
              {detail.exposures.map((exposure) => (
                <option key={exposure.exposureId} value={exposure.exposureId}>
                  #{exposure.attemptNo} · {exposure.requestKind}
                </option>
              ))}
            </select>
            <label htmlFor="run-feedback-text">{t('agentRunFeedbackText', locale)}</label>
            <textarea
              id="run-feedback-text"
              value={feedbackText}
              maxLength={8_000}
              disabled={savingFeedback}
              placeholder={t('agentRunFeedbackPlaceholder', locale)}
              onChange={(event) => setFeedbackText(event.target.value)}
            />
            <div className={inspector.actionRow}>
              <button
                type="button"
                disabled={savingFeedback}
                onClick={() => {
                  setFeedbackOpen(false);
                  setFeedbackAttempt(null);
                  setFeedbackError(null);
                }}
              >
                {t('agentRunFeedbackCancel', locale)}
              </button>
              <button type="button" disabled={savingFeedback || [...feedbackText].length < 1 || [...feedbackText].length > 4_000} onClick={saveFeedback}>
                {t(savingFeedback ? 'agentRunFeedbackSaving' : 'agentRunFeedbackSave', locale)}
              </button>
            </div>
          </div>
        ) : (
          <button type="button" onClick={openFeedback}>
            {t('agentRunRecordFeedback', locale)}
          </button>
        )}
      </section>
      <section>
        <p className={primitives.eyebrow}>{t('agentRunDangerZone', locale)}</p>
        <p>{t('agentRunDeleteBoundary', locale)}</p>
        <button type="button" onClick={beginPreview}>
          {t('agentRunPreviewDelete', locale)}
        </button>
        {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      </section>
      <Dialog
        open={preview !== null}
        title={t('agentRunDeleteTitle', locale)}
        closeLabel={t('agentRunDeleteCancel', locale)}
        closeDisabled={deleting}
        onClose={() => {
          setPreview(null);
          setDeleteCommandId(null);
        }}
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
              <button
                type="button"
                disabled={deleting}
                onClick={() => {
                  setPreview(null);
                  setDeleteCommandId(null);
                }}
              >
                {t('agentRunDeleteCancel', locale)}
              </button>
              <button type="button" disabled={deleting} onClick={confirmDelete}>
                {deleting ? t('agentRunDeleting', locale) : t('agentRunConfirmDelete', locale)}
              </button>
            </div>
          </>
        )}
      </Dialog>
    </div>
  );
}
