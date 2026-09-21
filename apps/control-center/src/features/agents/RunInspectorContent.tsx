import type {
  AgentRunDeletionPreviewResponse,
  AgentRunDetailResponse,
  AgentRunFeedbackResponse,
  AgentRunFeedbackCommand,
  AgentRunsResponse,
  AgentRunStopResponse,
} from '@sapilume/core/control-center/agent-runtime-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { pathForRoute } from '../../app/route-paths';
import { agentRuntimeClient } from '../../api/agent-runtime-client';
import { commandErrorText, commandWasDefinitelyRejected } from '../../api/command-error';
import { ApiCommandError } from '../../api/transport';
import inspector from '../../components/inspector-content.module.css';
import primitives from '../../components/primitives.module.css';
import { translateAgent as t } from '../../i18n/agents';
import { useInspector } from '../../inspector/InspectorProvider';
import {
  RunContextAttemptsSection,
  RunDeletionSection,
  RunFactsSection,
  RunFeedbackSection,
  type RunFeedbackDraft,
  type RunFeedbackFormState,
} from './RunInspectorSections';
import { RunSuggestionSection } from './RunSuggestionSection';

function dateTime(value: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value));
}

function runReadErrorText(error: unknown, locale: Locale): string {
  if (!(error instanceof ApiCommandError && error.status === 410)) return commandErrorText(error, locale);
  return locale === 'zh' ? '已删除' : 'Deleted';
}

type RunSuggestion = NonNullable<AgentRunDetailResponse['suggestion']>;
type RunFact = AgentRunDetailResponse['facts'][number];

function initialFeedbackForm(runId: string): RunFeedbackFormState {
  return { mode: 'PLAIN', exposureId: null, note: '', runIds: [runId], helpfulness: null, outcome: null, reasons: [], judgments: [] };
}

function feedbackAttemptForDraft(
  draft: RunFeedbackDraft,
  existing: { draftKey: string; command: AgentRunFeedbackCommand } | null,
): { draftKey: string; command: AgentRunFeedbackCommand } {
  const draftKey = JSON.stringify(draft);
  if (existing?.draftKey === draftKey) return existing;
  return {
    draftKey,
    command:
      draft.kind === 'PLAIN'
        ? { commandId: globalThis.crypto.randomUUID(), exposureId: draft.exposureId, text: draft.text }
        : {
            commandId: globalThis.crypto.randomUUID(),
            expectedFeedbackRevision: 0,
            feedback: { ...draft.feedback, feedbackId: globalThis.crypto.randomUUID() },
          },
  };
}

export function RunInspectorContent({
  runId,
  locale,
  authorityRevision,
  interactionIdentity,
}: {
  runId: string;
  locale: Locale;
  authorityRevision: string;
  interactionIdentity: string;
}) {
  const { closeInspector, openInspector } = useInspector();
  const [detail, setDetail] = useState<AgentRunDetailResponse | null>(null);
  const [selectedExposureId, setSelectedExposureId] = useState<string | null>(null);
  const [preview, setPreview] = useState<AgentRunDeletionPreviewResponse | null>(null);
  const [deleteCommandId, setDeleteCommandId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [loadingFacts, setLoadingFacts] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackForm, setFeedbackForm] = useState<RunFeedbackFormState>(() => initialFeedbackForm(runId));
  const [feedbackRunOptions, setFeedbackRunOptions] = useState<AgentRunsResponse['items']>([]);
  const [feedbackAttempt, setFeedbackAttempt] = useState<{ draftKey: string; command: AgentRunFeedbackCommand } | null>(null);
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
  const [readError, setReadError] = useState<unknown | null>(null);
  const [factsError, setFactsError] = useState<unknown | null>(null);
  const [mutationError, setMutationError] = useState<unknown | null>(null);
  const detailRequest = useRef<AbortController | null>(null);
  const factsRequest = useRef<AbortController | null>(null);
  const refreshSequence = useRef(0);
  const factsSequence = useRef(0);
  const activeRunId = useRef(runId);
  const activeInteractionIdentity = useRef(`${interactionIdentity}:${runId}`);
  const resetIdentity = useRef<string | null>(null);
  const previousAuthorityRevision = useRef<string | null>(null);
  activeRunId.current = runId;
  activeInteractionIdentity.current = `${interactionIdentity}:${runId}`;

  const refreshDetail = useCallback(async (requestedRunId: string, showLoading = false) => {
    detailRequest.current?.abort();
    factsRequest.current?.abort();
    factsSequence.current += 1;
    setLoadingFacts(false);
    const controller = new AbortController();
    detailRequest.current = controller;
    const sequence = ++refreshSequence.current;
    if (showLoading) setLoading(true);
    setReadError(null);
    setFactsError(null);
    try {
      const refreshed = await agentRuntimeClient.inspectRun(requestedRunId, controller.signal);
      if (controller.signal.aborted || activeRunId.current !== requestedRunId || refreshSequence.current !== sequence) return;
      setDetail((current) =>
        current === null || current.run.runId !== requestedRunId || refreshed.run.revision >= current.run.revision ? refreshed : current,
      );
      setSelectedExposureId((current) =>
        current !== null && refreshed.exposures.some((exposure) => exposure.exposureId === current)
          ? current
          : (refreshed.exposures.at(-1)?.exposureId ?? null),
      );
    } catch (failure) {
      if (controller.signal.aborted || activeRunId.current !== requestedRunId || refreshSequence.current !== sequence) return;
      if (failure instanceof ApiCommandError && failure.status === 410) setDetail(null);
      setReadError(failure);
    } finally {
      if (!controller.signal.aborted && activeRunId.current === requestedRunId && refreshSequence.current === sequence) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const nextIdentity = `${interactionIdentity}:${runId}`;
    const changedIdentity = resetIdentity.current !== nextIdentity;
    const changedAuthority = previousAuthorityRevision.current !== authorityRevision;
    resetIdentity.current = nextIdentity;
    previousAuthorityRevision.current = authorityRevision;
    if (changedIdentity) {
      refreshSequence.current += 1;
      factsSequence.current += 1;
      factsRequest.current?.abort();
      setDetail(null);
      setSelectedExposureId(null);
      setPreview(null);
      setDeleteCommandId(null);
      setLoadingFacts(false);
      setFeedbackOpen(false);
      setFeedbackForm(initialFeedbackForm(runId));
      setFeedbackRunOptions([]);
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
      setMutationError(null);
    } else if (changedAuthority) {
      setDetail(null);
    }
    void refreshDetail(runId, changedIdentity || changedAuthority);
    const refreshOnFocus = () => void refreshDetail(runId);
    window.addEventListener('focus', refreshOnFocus);
    return () => {
      detailRequest.current?.abort();
      factsRequest.current?.abort();
      window.removeEventListener('focus', refreshOnFocus);
    };
  }, [authorityRevision, interactionIdentity, refreshDetail, runId]);

  if (loading && detail === null) return <p role="status">{t('agentRunsLoading', locale)}</p>;
  if (detail === null) {
    return <p role="alert">{readError === null ? t('agentRunUnavailable', locale) : runReadErrorText(readError, locale)}</p>;
  }

  const run = detail.run;
  const suggestion = detail.suggestion;
  const selectedExposure = detail.exposures.find((exposure) => exposure.exposureId === selectedExposureId) ?? detail.exposures.at(-1) ?? null;

  const beginPreview = () => {
    const requestedRunId = run.runId;
    const requestedInteractionIdentity = activeInteractionIdentity.current;
    setMutationError(null);
    void agentRuntimeClient.previewDeletion(requestedRunId, run.revision).then(
      (result) => {
        if (activeRunId.current !== requestedRunId || activeInteractionIdentity.current !== requestedInteractionIdentity) return;
        setDeleteCommandId(globalThis.crypto.randomUUID());
        setPreview(result);
      },
      async (failure) => {
        if (activeRunId.current !== requestedRunId || activeInteractionIdentity.current !== requestedInteractionIdentity) return;
        setMutationError(failure);
        if (!(failure instanceof ApiCommandError && failure.code === 'AGENT_RUN_REVISION_CONFLICT')) return;
        await refreshDetail(requestedRunId);
      },
    );
  };

  const confirmDelete = () => {
    if (preview === null || deleteCommandId === null) return;
    const requestedInteractionIdentity = activeInteractionIdentity.current;
    setDeleting(true);
    setMutationError(null);
    void agentRuntimeClient
      .deleteRun(run.runId, {
        commandId: deleteCommandId,
        expectedRunRevision: preview.runRevision,
        expectedDeletionGeneration: preview.deletionGeneration,
      })
      .then(
        () => {
          if (activeInteractionIdentity.current !== requestedInteractionIdentity) return;
          window.dispatchEvent(new CustomEvent('sapilume:agent-runs-changed', { detail: { focusArchive: true } }));
          closeInspector();
        },
        (failure) => {
          if (activeInteractionIdentity.current === requestedInteractionIdentity) setMutationError(failure);
        },
      )
      .finally(() => {
        if (activeInteractionIdentity.current === requestedInteractionIdentity) setDeleting(false);
      });
  };

  const loadMoreFacts = () => {
    if (detail.nextFactCursor === null) return;
    factsRequest.current?.abort();
    const controller = new AbortController();
    factsRequest.current = controller;
    const sequence = ++factsSequence.current;
    const requestedRunId = run.runId;
    const requestedInteractionIdentity = activeInteractionIdentity.current;
    setLoadingFacts(true);
    setFactsError(null);
    void agentRuntimeClient
      .listRunFacts(requestedRunId, detail.nextFactCursor, controller.signal)
      .then(
        (page) => {
          if (
            controller.signal.aborted ||
            factsSequence.current !== sequence ||
            activeRunId.current !== requestedRunId ||
            activeInteractionIdentity.current !== requestedInteractionIdentity
          )
            return;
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
        (failure) =>
          !controller.signal.aborted &&
          factsSequence.current === sequence &&
          activeInteractionIdentity.current === requestedInteractionIdentity &&
          setFactsError(failure),
      )
      .finally(
        () =>
          !controller.signal.aborted &&
          factsSequence.current === sequence &&
          activeInteractionIdentity.current === requestedInteractionIdentity &&
          setLoadingFacts(false),
      );
  };

  const openFeedback = () => {
    setFeedbackForm((current) => ({ ...current, exposureId: selectedExposure?.exposureId ?? null }));
    setFeedbackAttempt(null);
    setFeedbackResult(null);
    setFeedbackOpen(true);
    setFeedbackError(null);
    const identity = activeInteractionIdentity.current;
    void agentRuntimeClient.listRuns({ agentRegistrationId: run.agentRegistrationId, limit: 100 }).then(
      (page) => {
        if (activeInteractionIdentity.current === identity) setFeedbackRunOptions(page.items);
      },
      (failure) => {
        if (activeInteractionIdentity.current === identity) setFeedbackError(failure);
      },
    );
  };

  const saveFeedback = (draft: RunFeedbackDraft) => {
    const requestedInteractionIdentity = activeInteractionIdentity.current;
    const attempt = feedbackAttemptForDraft(draft, feedbackAttempt);
    setFeedbackAttempt(attempt);
    setSavingFeedback(true);
    setFeedbackError(null);
    void agentRuntimeClient
      .recordFeedback(run.runId, attempt.command)
      .then(
        (result) => {
          if (activeInteractionIdentity.current !== requestedInteractionIdentity) return;
          setFeedbackResult(result);
          setFeedbackAttempt(null);
          setFeedbackOpen(false);
          setFeedbackForm(initialFeedbackForm(run.runId));
          setDetail((current) =>
            current === null
              ? current
              : {
                  ...current,
                  run: {
                    ...current.run,
                    revision: result.runRevision,
                    feedbackCount: current.run.feedbackCount + (result.created && result.feedbackRevision === 1 ? 1 : 0),
                  },
                },
          );
          window.dispatchEvent(new Event('sapilume:agent-runs-changed'));
          void refreshDetail(run.runId);
        },
        (failure) => {
          if (activeInteractionIdentity.current === requestedInteractionIdentity) setFeedbackError(failure);
        },
      )
      .finally(() => {
        if (activeInteractionIdentity.current === requestedInteractionIdentity) setSavingFeedback(false);
      });
  };

  const endCoordination = () => {
    const requestedRunId = run.runId;
    const requestedInteractionIdentity = activeInteractionIdentity.current;
    const attempt = endAttempt ?? { commandId: globalThis.crypto.randomUUID(), expectedRevision: run.revision };
    setEndAttempt(attempt);
    setEnding(true);
    setControlError(null);
    void agentRuntimeClient
      .endCoordination(requestedRunId, attempt)
      .then(
        async (result) => {
          if (activeRunId.current !== requestedRunId || activeInteractionIdentity.current !== requestedInteractionIdentity) return;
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
          await refreshDetail(requestedRunId);
        },
        async (failure) => {
          if (activeRunId.current !== requestedRunId || activeInteractionIdentity.current !== requestedInteractionIdentity) return;
          if (commandWasDefinitelyRejected(failure)) setEndAttempt(null);
          setControlError(failure);
          if (failure instanceof ApiCommandError && failure.code === 'AGENT_RUN_REVISION_CONFLICT') await refreshDetail(requestedRunId);
        },
      )
      .finally(() => {
        if (activeRunId.current === requestedRunId && activeInteractionIdentity.current === requestedInteractionIdentity) setEnding(false);
      });
  };

  const stopExternalRun = () => {
    const requestedRunId = run.runId;
    const requestedInteractionIdentity = activeInteractionIdentity.current;
    setStopping(true);
    setControlError(null);
    void agentRuntimeClient
      .stopRun(requestedRunId)
      .then(
        async (result) => {
          if (activeRunId.current !== requestedRunId || activeInteractionIdentity.current !== requestedInteractionIdentity) return;
          setStopResult(result);
          await refreshDetail(requestedRunId);
        },
        (failure) => {
          if (activeRunId.current === requestedRunId && activeInteractionIdentity.current === requestedInteractionIdentity) setControlError(failure);
        },
      )
      .finally(() => {
        if (activeRunId.current === requestedRunId && activeInteractionIdentity.current === requestedInteractionIdentity) setStopping(false);
      });
  };

  const dismissSuggestion = (currentSuggestion: RunSuggestion) => {
    const requestedRunId = run.runId;
    const requestedInteractionIdentity = activeInteractionIdentity.current;
    setDismissing(true);
    setSuggestionError(null);
    void agentRuntimeClient
      .dismissSuggestion(requestedRunId, currentSuggestion.reason)
      .then(
        async (result) => {
          if (activeRunId.current !== requestedRunId || activeInteractionIdentity.current !== requestedInteractionIdentity) return;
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
          await refreshDetail(requestedRunId);
        },
        (failure) => {
          if (activeRunId.current === requestedRunId && activeInteractionIdentity.current === requestedInteractionIdentity) setSuggestionError(failure);
        },
      )
      .finally(() => {
        if (activeRunId.current === requestedRunId && activeInteractionIdentity.current === requestedInteractionIdentity) setDismissing(false);
      });
  };

  const openFact = (fact: RunFact, trigger: HTMLButtonElement) => {
    if (fact.sourceId !== null && fact.evidenceSpanId !== null) {
      openInspector({ kind: 'source', id: fact.sourceId, evidenceSpanId: fact.evidenceSpanId }, trigger, pathForRoute('sources'));
    } else if (fact.cognitionId !== null) {
      openInspector({ kind: 'cognition', id: fact.cognitionId }, trigger, pathForRoute('hive'));
    }
  };

  return (
    <div className={inspector.stack} aria-busy={loading}>
      {readError === null ? null : <p role="alert">{runReadErrorText(readError, locale)}</p>}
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
          <button type="button" disabled={loading} onClick={() => void refreshDetail(run.runId)}>
            {t('agentRunsRefresh', locale)}
          </button>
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
      <RunContextAttemptsSection
        runId={run.runId}
        exposures={detail.exposures}
        selectedExposure={selectedExposure}
        locale={locale}
        onSelect={setSelectedExposureId}
      />
      <RunFactsSection
        facts={detail.facts}
        nextCursor={detail.nextFactCursor}
        loading={loadingFacts}
        error={factsError}
        locale={locale}
        onOpen={openFact}
        onLoadMore={loadMoreFacts}
      />
      <RunFeedbackSection
        key={`${interactionIdentity}:${run.runId}`}
        runId={run.runId}
        form={feedbackForm}
        onFormChange={setFeedbackForm}
        exposures={detail.exposures}
        facts={detail.facts}
        runOptions={feedbackRunOptions}
        feedbackOpen={feedbackOpen}
        feedbackResult={feedbackResult}
        feedbackError={feedbackError}
        saving={savingFeedback}
        locale={locale}
        onOpen={openFeedback}
        onCancel={() => {
          setFeedbackOpen(false);
          setFeedbackAttempt(null);
          setFeedbackError(null);
        }}
        onSave={saveFeedback}
        onInspectSource={(sourceId, evidenceSpanId, trigger) =>
          openInspector({ kind: 'source', id: sourceId, evidenceSpanId }, trigger, pathForRoute('sources'))
        }
        onInspectJudgment={(cognitionId, trigger) => openInspector({ kind: 'cognition', id: cognitionId }, trigger, pathForRoute('hive'))}
      />
      <RunDeletionSection
        preview={preview}
        deleting={deleting}
        error={mutationError}
        locale={locale}
        onPreview={beginPreview}
        onCancel={() => {
          setPreview(null);
          setDeleteCommandId(null);
        }}
        onConfirm={confirmDelete}
      />
    </div>
  );
}
