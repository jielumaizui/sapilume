import type {
  EvolutionEvaluationCreateCommand,
  EvolutionEvaluationDetailResponse,
  EvolutionEvaluationListResponse,
  EvolutionOverviewResponse,
} from '@sapilume/core/control-center/evolution-contract';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { commandErrorText } from '../api/command-error';
import { evolutionClient } from '../api/evolution-client';
import { ApiCommandError } from '../api/transport';
import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { evolutionObservationText, evolutionReasonText, evolutionText, nudgeRatingKey } from '../i18n/evolution';
import { useSession } from '../session/SessionProvider';
import { sessionIdentity as browserSessionIdentity } from '../session/session-state';
import { CapabilityLearningDetail } from './CapabilityLearningDetail';
import { EvaluationCreationActions } from './ImprovementEvaluationCreationActions';
import { type Draft, EvaluationDetail } from './ImprovementEvaluationDetail';
import { ImprovementGrantControls } from './ImprovementGrantControls';
import { ImprovementProgrammeControls } from './ImprovementProgrammeControls';
import styles from './improvements.module.css';
import { LearningMethodPanel } from './LearningMethodPanel';
import type { PageEntryProps } from './page-entry';

type View = 'DISCOVERY' | 'EVALUATIONS' | 'ACTIVE' | 'HISTORY';

const stateKey = {
  PROPOSING: 'stateProposing',
  NO_CANDIDATE: 'stateNoCandidate',
  QUEUED: 'stateQueued',
  RUNNING: 'stateQueued',
  AWAITING_JUDGMENT: 'pending',
  PASS: 'statePass',
  FAIL: 'stateFail',
  INSUFFICIENT: 'stateInsufficient',
  INVALIDATED: 'stateInvalidated',
  CANCELLED: 'stateCancelled',
  SUSPENDED: 'stateSuspended',
} as const;

export default function ImprovementsPage(props: PageEntryProps) {
  const { session } = useSession();
  const location = useLocation();
  const requestedEvaluation = new URLSearchParams(location.search).get('evaluation');
  const linkedEvaluationId = requestedEvaluation && /^[0-9a-f-]{36}$/iu.test(requestedEvaluation) ? requestedEvaluation : null;
  return <ImprovementsSessionPage key={`${browserSessionIdentity(session)}:${location.search}`} linkedEvaluationId={linkedEvaluationId} {...props} />;
}

function ImprovementsSessionPage({ eyebrow, title, displayTitle, linkedEvaluationId }: PageEntryProps & { linkedEvaluationId: string | null }) {
  const { session, refresh } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const location = useLocation();
  const requestedLearning = new URLSearchParams(location.search).get('learning');
  const learningId = requestedLearning !== null && /^[0-9a-f-]{36}$/iu.test(requestedLearning) ? requestedLearning : null;
  const label = (key: Parameters<typeof evolutionText>[0]) => evolutionText(key, locale);
  const stateLabel = (state: string) => (state in stateKey ? label(stateKey[state as keyof typeof stateKey]) : state);
  const [overview, setOverview] = useState<EvolutionOverviewResponse | null>(null);
  const [view, setView] = useState<View>(linkedEvaluationId === null ? 'DISCOVERY' : 'EVALUATIONS');
  const [evaluations, setEvaluations] = useState<EvolutionEvaluationListResponse['items']>([]);
  const [listLoading, setListLoading] = useState(false);
  const [evaluationCursor, setEvaluationCursor] = useState<EvolutionEvaluationListResponse['nextCursor']>(null);
  const [pageCursor, setPageCursor] = useState<EvolutionEvaluationListResponse['nextCursor']>(null);
  const [previousPages, setPreviousPages] = useState<EvolutionEvaluationListResponse['nextCursor'][]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(linkedEvaluationId);
  const [detail, setDetail] = useState<EvolutionEvaluationDetailResponse | null>(null);
  const [unitCursor, setUnitCursor] = useState(-1);
  const [previousUnitPages, setPreviousUnitPages] = useState<number[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [budget, setBudget] = useState(0);
  const [nudgeLimit, setNudgeLimit] = useState<'OFF' | 'QUIET' | 'NORMAL'>('NORMAL');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const [shownNudge, setShownNudge] = useState<{
    candidateId: string;
    evaluationId: string;
    promptRevision: number;
    mode: 'NORMAL' | 'QUIET';
    eligibleAtMs: number;
    presentationId: string;
  } | null>(null);
  const [nudgeFeedbackSent, setNudgeFeedbackSent] = useState<string | null>(null);
  const selectedRef = useRef<string | null>(null);
  const refreshEpochRef = useRef(refreshEpoch);
  const listGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const listRequest = useRef<AbortController | null>(null);
  const detailRequest = useRef<AbortController | null>(null);
  const listIdentity = useRef<string | null>(null);
  const detailIdentity = useRef<string | null>(null);
  const nudgeRef = useRef<HTMLDivElement | null>(null);
  const acknowledgedNudge = useRef<string | null>(null);
  const pendingCreate = useRef<{ key: string; command: EvolutionEvaluationCreateCommand } | null>(null);
  const pollDelay = useRef(2_000);
  selectedRef.current = selectedId;
  refreshEpochRef.current = refreshEpoch;
  const currentListIdentity = `${view}:${pageCursor?.createdAtMs ?? ''}:${pageCursor?.evaluationId ?? ''}`;
  const currentDetailIdentity = selectedId === null ? null : `${selectedId}:${unitCursor}`;
  const visibleEvaluations = listIdentity.current === currentListIdentity ? evaluations : [];
  const visibleListLoading = listLoading || listIdentity.current !== currentListIdentity;
  const visibleDetail = currentDetailIdentity !== null && detailIdentity.current === currentDetailIdentity ? detail : null;

  const cancelListRead = () => {
    listGeneration.current += 1;
    listRequest.current?.abort();
  };
  const cancelDetailRead = () => {
    detailGeneration.current += 1;
    detailRequest.current?.abort();
  };
  const selectEvaluation = (id: string) => {
    if (id !== selectedRef.current || unitCursor !== -1) cancelDetailRead();
    setSelectedId(id);
    setUnitCursor(-1);
    setPreviousUnitPages([]);
  };

  useEffect(() => {
    const nudge = overview?.nudge;
    const element = nudgeRef.current;
    if (view !== 'DISCOVERY' || nudge === null || nudge === undefined || element === null) return;
    const identity = `${nudge.candidateId}:${nudge.promptRevision}`;
    if (acknowledgedNudge.current === identity) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting) || acknowledgedNudge.current === identity) return;
      acknowledgedNudge.current = identity;
      observer.disconnect();
      void evolutionClient
        .acknowledgeNudge({
          commandId: crypto.randomUUID(),
          candidateId: nudge.candidateId,
          promptRevision: nudge.promptRevision,
        })
        .then(
          ({ presentationId }) => setShownNudge({ ...nudge, presentationId }),
          (failure) => {
            acknowledgedNudge.current = null;
            setError(failure);
          },
        );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [overview?.nudge, view]);

  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    setLoadError(false);
    setLoading(true);
    void evolutionClient.overview(controller.signal).then(
      (nextOverview) => {
        if (!current || refreshEpochRef.current !== refreshEpoch) return;
        setOverview(nextOverview);
        pollDelay.current = 2_000;
        setBudget(nextOverview.remoteAttemptBudget);
        setNudgeLimit(nextOverview.nudgeLimit);
        setLoading(false);
      },
      () => {
        if (current && refreshEpochRef.current === refreshEpoch) {
          setLoadError(true);
          setLoading(false);
        }
      },
    );
    return () => {
      current = false;
      controller.abort();
    };
  }, [refreshEpoch]);

  useEffect(() => {
    if (view !== 'EVALUATIONS' && view !== 'HISTORY') {
      listIdentity.current = null;
      return;
    }
    const controller = new AbortController();
    listRequest.current = controller;
    const generation = ++listGeneration.current;
    let current = true;
    setListLoading(true);
    if (listIdentity.current !== currentListIdentity) {
      listIdentity.current = currentListIdentity;
      setEvaluations([]);
      setEvaluationCursor(null);
    }
    void evolutionClient.listEvaluations(pageCursor, controller.signal, view === 'HISTORY').then(
      (list) => {
        if (!current || listGeneration.current !== generation || refreshEpochRef.current !== refreshEpoch) return;
        setEvaluations(list.items);
        setEvaluationCursor(list.nextCursor);
        setListLoading(false);
      },
      () => {
        if (current && listGeneration.current === generation && refreshEpochRef.current === refreshEpoch) {
          setLoadError(true);
          setListLoading(false);
        }
      },
    );
    return () => {
      current = false;
      listGeneration.current += 1;
      controller.abort();
      if (listRequest.current === controller) listRequest.current = null;
    };
  }, [view, pageCursor, refreshEpoch, currentListIdentity]);

  useEffect(() => {
    if (selectedId === null) {
      detailIdentity.current = null;
      setDetail(null);
      return;
    }
    const id = selectedId;
    const controller = new AbortController();
    detailRequest.current = controller;
    const generation = ++detailGeneration.current;
    let current = true;
    if (detailIdentity.current !== currentDetailIdentity) {
      detailIdentity.current = currentDetailIdentity;
      setDetail(null);
    }
    void evolutionClient.evaluationDetail(id, unitCursor, controller.signal).then(
      (value) => {
        if (current && detailGeneration.current === generation && selectedRef.current === id && refreshEpochRef.current === refreshEpoch) setDetail(value);
      },
      () => {
        if (current && detailGeneration.current === generation && refreshEpochRef.current === refreshEpoch) setLoadError(true);
      },
    );
    return () => {
      current = false;
      detailGeneration.current += 1;
      controller.abort();
      if (detailRequest.current === controller) detailRequest.current = null;
    };
  }, [selectedId, unitCursor, refreshEpoch, currentDetailIdentity]);

  useEffect(() => {
    const onFocus = () => setRefreshEpoch((value) => value + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  useEffect(() => {
    const active = view === 'EVALUATIONS' && (overview?.evaluationCounts.inProgress ?? 0) > 0;
    if (!active || loading || listLoading) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (document.visibilityState !== 'visible') return;
      timer = setTimeout(() => setRefreshEpoch((value) => value + 1), pollDelay.current);
    };
    if (loadError) pollDelay.current = Math.min(10_000, pollDelay.current * 2);
    schedule();
    const onVisibility = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (document.visibilityState === 'visible') setRefreshEpoch((value) => value + 1);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [view, overview?.evaluationCounts.inProgress, loading, listLoading, loadError]);

  const mutate = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      await refresh().catch(() => undefined);
      setLoading(true);
      setRefreshEpoch((value) => value + 1);
      return true;
    } catch (failure) {
      setError(failure);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const loadMoreUnits = async () => {
    if (visibleDetail?.nextOrdinal === null || visibleDetail === null) return;
    cancelDetailRead();
    setPreviousUnitPages((pages) => [...pages, unitCursor]);
    setUnitCursor(visibleDetail.nextOrdinal);
  };

  const nudgeDisplay = overview?.nudge ?? shownNudge;

  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} displayTitle={displayTitle} description={label('description')} />
      {learningId === null ? null : <CapabilityLearningDetail key={learningId} id={learningId} locale={locale} />}
      <LearningMethodPanel locale={locale} epoch={refreshEpoch} />
      {loading && overview === null ? <p role="status">{label('loading')}</p> : null}
      {loadError ? (
        <p role="alert">
          {label('loadError')}{' '}
          <button type="button" onClick={() => setRefreshEpoch((value) => value + 1)}>
            {label('retry')}
          </button>
        </p>
      ) : null}
      {error === null ? null : (
        <p role="alert">
          {error instanceof ApiCommandError &&
          ['EVOLUTION_EVALUATION_CAPACITY', 'EVOLUTION_CANDIDATE_CAPACITY', 'BEHAVIOR_APPROVAL_CAPACITY'].includes(error.code)
            ? label('capacityReached')
            : commandErrorText(error, locale)}
        </p>
      )}
      <nav className={styles.actions} aria-label={label('views')}>
        {(['DISCOVERY', 'EVALUATIONS', 'ACTIVE', 'HISTORY'] as const).map((item) => (
          <button
            key={item}
            type="button"
            aria-pressed={view === item}
            onClick={() => {
              if (view === item) return;
              cancelListRead();
              cancelDetailRead();
              setView(item);
              setSelectedId(null);
              setPageCursor(null);
              setPreviousPages([]);
              setUnitCursor(-1);
              setPreviousUnitPages([]);
              setLoadError(false);
            }}
          >
            {label(item === 'DISCOVERY' ? 'viewDiscovery' : item === 'EVALUATIONS' ? 'viewEvaluations' : item === 'ACTIVE' ? 'viewActive' : 'viewHistory')}
          </button>
        ))}
      </nav>
      <button type="button" onClick={() => setRefreshEpoch((value) => value + 1)}>
        {label('refresh')}
      </button>
      {view === 'DISCOVERY' ? (
        <>
          <section className={primitives.surfaceCard} aria-labelledby="improvement-current-summary">
            <h2 id="improvement-current-summary">{label('activePolicy')}</h2>
            <p>{overview?.policy?.state === 'ACTIVE' ? label('learnedPolicy') : label('baselinePolicy')}</p>
            {overview ? (
              <p>
                {label('summaryCounts')
                  .replace('{total}', String(overview.evaluationCounts.total))
                  .replace('{pending}', String(overview.evaluationCounts.inProgress))
                  .replace('{judgment}', String(overview.evaluationCounts.awaitingJudgment))
                  .replace('{passed}', String(overview.evaluationCounts.passed))}
              </p>
            ) : null}
            {overview ? (
              <p>
                {label(
                  overview.evaluationCounts.awaitingJudgment > 0
                    ? 'nextJudge'
                    : overview.evaluationCounts.inProgress > 0
                      ? 'nextWait'
                      : overview.evaluationCounts.passed > 0
                        ? 'nextReview'
                        : 'nextDiscover',
                )}
              </p>
            ) : null}
            {overview?.policy?.observationState ? (
              <p>
                {label('observation')}: {evolutionObservationText(overview.policy.observationState, locale)}
              </p>
            ) : null}
            {overview?.nudge ? (
              <button
                type="button"
                onClick={() => {
                  selectEvaluation(overview.nudge!.evaluationId);
                  setView('EVALUATIONS');
                }}
              >
                {label('details')}
              </button>
            ) : null}
          </section>
          {overview?.canLearn && overview.nudgeLimit !== 'OFF' && nudgeDisplay ? (
            <NudgeCard
              nudge={nudgeDisplay}
              shownNudge={shownNudge}
              feedbackSent={nudgeFeedbackSent === shownNudge?.presentationId}
              busy={busy}
              nudgeRef={nudgeRef}
              label={label}
              mutate={mutate}
              onDetails={() => {
                selectEvaluation(nudgeDisplay.evaluationId);
                setView('EVALUATIONS');
              }}
              onFeedbackSent={() => setNudgeFeedbackSent(shownNudge?.presentationId ?? null)}
            />
          ) : null}
          <ImprovementProgrammeControls
            overview={overview}
            budget={budget}
            setBudget={setBudget}
            nudgeLimit={nudgeLimit}
            setNudgeLimit={setNudgeLimit}
            busy={busy || loading || loadError}
            label={label}
            locale={locale}
            mutate={mutate}
          />

          <ImprovementGrantControls overview={overview} busy={busy} label={label} mutate={mutate} />
        </>
      ) : null}
      {view === 'ACTIVE' ? <ActiveView overview={overview} busy={busy} label={label} mutate={mutate} locale={locale} /> : null}
      {view === 'EVALUATIONS' || view === 'HISTORY' ? (
        <>
          <section className={primitives.surfaceCard} aria-labelledby="improvement-evaluations">
            <h2 id="improvement-evaluations">{label(view === 'HISTORY' ? 'history' : 'evaluations')}</h2>
            {view === 'EVALUATIONS' ? (
              <EvaluationCreationActions
                overview={overview}
                busy={busy}
                label={label}
                mutate={mutate}
                refreshEpoch={refreshEpoch}
                pendingCreate={pendingCreate}
                onCreated={(evaluationId) => {
                  selectEvaluation(evaluationId);
                  setView('EVALUATIONS');
                }}
              />
            ) : null}
            {visibleListLoading ? <p role="status">{label('loading')}</p> : null}
            {visibleEvaluations.length === 0 ? (
              !visibleListLoading && !loadError ? (
                <p>{label('noEvaluations')}</p>
              ) : null
            ) : (
              <ul className={styles.list}>
                {visibleEvaluations.map((evaluation) => (
                  <li key={evaluation.evaluationId}>
                    <button
                      type="button"
                      aria-current={selectedId === evaluation.evaluationId ? 'true' : undefined}
                      onClick={() => {
                        selectEvaluation(evaluation.evaluationId);
                      }}
                    >
                      {label('details')} · {stateLabel(evaluation.state)}
                    </button>
                    <span className={styles.identity}>{evaluation.evaluationId}</span>
                  </li>
                ))}
              </ul>
            )}
            {evaluationCursor === null ? null : (
              <button
                type="button"
                disabled={visibleListLoading}
                onClick={() => {
                  cancelListRead();
                  setPreviousPages((pages) => [...pages, pageCursor]);
                  setPageCursor(evaluationCursor);
                }}
              >
                {label('more')}
              </button>
            )}
            {pageCursor === null ? null : (
              <button
                type="button"
                disabled={visibleListLoading}
                onClick={() => {
                  cancelListRead();
                  setPageCursor(previousPages.at(-1) ?? null);
                  setPreviousPages((pages) => pages.slice(0, -1));
                }}
              >
                {label('previous')}
              </button>
            )}
          </section>

          {visibleDetail === null ? null : (
            <EvaluationDetail
              detail={visibleDetail}
              drafts={drafts}
              setDrafts={setDrafts}
              busy={busy}
              detailPaging={false}
              loadMoreUnits={loadMoreUnits}
              previousUnits={
                unitCursor === -1
                  ? null
                  : () => {
                      cancelDetailRead();
                      setUnitCursor(previousUnitPages.at(-1) ?? -1);
                      setPreviousUnitPages((pages) => pages.slice(0, -1));
                    }
              }
              overview={overview}
              mutate={mutate}
              label={label}
              stateLabel={stateLabel}
              locale={locale}
            />
          )}
        </>
      ) : null}
    </div>
  );
}

type Label = (key: Parameters<typeof evolutionText>[0]) => string;
type Mutate = (operation: () => Promise<unknown>) => Promise<boolean>;

function NudgeCard({
  nudge,
  shownNudge,
  feedbackSent,
  busy,
  nudgeRef,
  label,
  mutate,
  onDetails,
  onFeedbackSent,
}: {
  nudge: NonNullable<EvolutionOverviewResponse['nudge']>;
  shownNudge: { candidateId: string; promptRevision: number; presentationId: string } | null;
  feedbackSent: boolean;
  busy: boolean;
  nudgeRef: RefObject<HTMLDivElement | null>;
  label: Label;
  mutate: Mutate;
  onDetails: () => void;
  onFeedbackSent: () => void;
}) {
  return (
    <div ref={nudgeRef} className={primitives.surfaceCard}>
      <p>{label('candidateNudge')}</p>
      <button type="button" onClick={onDetails}>
        {label('details')}
      </button>
      {shownNudge?.candidateId !== nudge.candidateId || shownNudge?.promptRevision !== nudge.promptRevision || feedbackSent ? null : (
        <div className={styles.actions}>
          {(nudge.mode === 'NORMAL'
            ? (['USEFUL', 'TOO_FREQUENT', 'QUIET_BETTER', 'BOTH_BAD', 'UNKNOWN'] as const)
            : (['USEFUL', 'MISSED_NEEDED_PROMPT', 'NORMAL_BETTER', 'BOTH_BAD', 'UNKNOWN'] as const)
          ).map((rating) => (
            <button
              key={rating}
              type="button"
              disabled={busy}
              onClick={() => {
                const feedbackId = crypto.randomUUID();
                void mutate(() =>
                  evolutionClient.nudgeFeedback({
                    commandId: crypto.randomUUID(),
                    expectedFeedbackRevision: 0,
                    feedback: { kind: 'NudgeFeedbackV1', feedbackId, presentationId: shownNudge.presentationId, rating, note: '', reportedBy: 'USER' },
                  }),
                ).then((saved) => {
                  if (saved) onFeedbackSent();
                });
              }}
            >
              {label(nudgeRatingKey(rating))} · {label('useNudgeFeedback')}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ActiveView({
  overview,
  busy,
  label,
  mutate,
  locale,
}: {
  overview: EvolutionOverviewResponse | null;
  busy: boolean;
  label: Label;
  mutate: Mutate;
  locale: 'zh' | 'en';
}) {
  return (
    <>
      <section className={primitives.surfaceCard} aria-labelledby="improvement-active">
        <h2 id="improvement-active">{label('activePolicy')}</h2>
        <p>{overview?.policy?.state === 'ACTIVE' ? label('learnedPolicy') : label('baselinePolicy')}</p>
        {overview?.policy?.activeEvaluationId ? <p className={styles.identity}>{overview.policy.activeEvaluationId}</p> : null}
        {overview?.policy?.observationState ? (
          <p>
            {label('observation')}: {evolutionObservationText(overview.policy.observationState, locale)}
          </p>
        ) : null}
        {overview?.policy?.reasonCode ? (
          <div>
            <p>{evolutionReasonText(overview.policy.reasonCode, locale)}</p>
            <details>
              <summary>{locale === 'zh' ? '技术原因' : 'Technical reason'}</summary>
              <code>{overview.policy.reasonCode}</code>
            </details>
          </div>
        ) : null}
        {overview?.policy?.state === 'ACTIVE' ? (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void mutate(() =>
                evolutionClient.rollback({
                  commandId: crypto.randomUUID(),
                  expectedPolicyRevision: overview.policy!.revision,
                }),
              )
            }
          >
            {label('rollback')}
          </button>
        ) : null}
        {overview?.policy?.state === 'SUSPENDED' ? (
          <>
            {overview.policy.reasonCode === 'QA_QUALIFICATION_EXPIRED' && overview.policy.activeEvaluationId ? (
              <>
                <p className={primitives.hint}>{label('qaResumeExplanation')}</p>
                <button
                  type="button"
                  disabled={busy || !overview.canLearn}
                  onClick={() =>
                    void mutate(() =>
                      evolutionClient.qualifySuspendedQa({
                        evaluationId: overview.policy!.activeEvaluationId!,
                        expectedPolicyRevision: overview.policy!.revision,
                      }),
                    )
                  }
                >
                  {label('qaRequalify')}
                </button>
                <button
                  type="button"
                  disabled={busy || !overview.canLearn}
                  onClick={() =>
                    void mutate(() =>
                      evolutionClient.resume({
                        commandId: crypto.randomUUID(),
                        evaluationId: overview.policy!.activeEvaluationId!,
                        expectedPolicyRevision: overview.policy!.revision,
                      }),
                    )
                  }
                >
                  {label('qaResume')}
                </button>
                <button
                  type="button"
                  disabled={busy || !overview.canLearn}
                  onClick={() =>
                    void mutate(() =>
                      evolutionClient.requalify({
                        commandId: crypto.randomUUID(),
                        expectedProgrammeRevision: overview.revision,
                        expectedPolicyRevision: overview.policy!.revision,
                      }),
                    )
                  }
                >
                  {label('requalify')}
                </button>
              </>
            ) : (
              <>
                <p className={primitives.hint}>{label('requalifyExplanation')}</p>
                <button
                  type="button"
                  disabled={busy || !overview.canLearn}
                  onClick={() =>
                    void mutate(() =>
                      evolutionClient.requalify({
                        commandId: crypto.randomUUID(),
                        expectedProgrammeRevision: overview.revision,
                        expectedPolicyRevision: overview.policy!.revision,
                      }),
                    )
                  }
                >
                  {label('requalify')}
                </button>
              </>
            )}
          </>
        ) : null}
      </section>

      <section className={primitives.surfaceCard} aria-labelledby="improvement-shadow">
        <h2 id="improvement-shadow">{label('shadowTitle')}</h2>
        <p className={primitives.hint}>{label('shadowExplanation')}</p>
        {overview?.shadow ? (
          <>
            <p>
              {label('shadowProgress')}: {overview.shadow.observedUnitCount}/50
            </p>
            <p className={styles.identity}>{overview.shadow.shadowId}</p>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void mutate(() =>
                  evolutionClient.cancelShadow({
                    commandId: crypto.randomUUID(),
                    shadowId: overview.shadow!.shadowId,
                    expectedSessionRevision: overview.shadow!.revision,
                  }),
                )
              }
            >
              {label('shadowCancel')}
            </button>
          </>
        ) : null}
      </section>
    </>
  );
}
