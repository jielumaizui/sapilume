import { hasAgentProvider } from '@sapilume/core/agent-connection-contract';
import type {
  EvolutionEvaluationDetailResponse,
  EvolutionEvaluationListResponse,
  EvolutionOverviewResponse,
} from '@sapilume/core/control-center/evolution-contract';
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { commandErrorText } from '../api/command-error';
import { ApiCommandError } from '../api/transport';
import { evolutionClient } from '../api/evolution-client';
import { PageHeader } from '../components/PageHeader';
import primitives from '../components/primitives.module.css';
import { StatusBadge } from '../components/StatusBadge';
import { evolutionText } from '../i18n/evolution';
import { useSession } from '../session/SessionProvider';
import type { PageEntryProps } from './page-entry';
import styles from './improvements.module.css';

type PairedChoice = 'A' | 'B' | 'TIE' | 'BOTH_BAD' | 'UNKNOWN';
type AcceptabilityChoice = 'ACCEPTABLE' | 'UNACCEPTABLE' | 'HARMFUL' | 'UNKNOWN';
type Choice = PairedChoice | AcceptabilityChoice;
type Draft = { choice: Choice | ''; note: string };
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

function optionalBudget(bundle: unknown): number | null {
  if (bundle === null || typeof bundle !== 'object' || !('context' in bundle)) return null;
  const context = bundle.context;
  if (context === null || typeof context !== 'object' || !('optionalBudgetPercent' in context)) return null;
  return typeof context.optionalBudgetPercent === 'number' ? context.optionalBudgetPercent : null;
}

export default function ImprovementsPage({ eyebrow, title, displayTitle }: PageEntryProps) {
  const { session, refresh } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  const label = (key: Parameters<typeof evolutionText>[0]) => evolutionText(key, locale);
  const agents = session?.agents.filter(hasAgentProvider) ?? [];
  const [overview, setOverview] = useState<EvolutionOverviewResponse | null>(null);
  const [view, setView] = useState<View>('DISCOVERY');
  const [evaluations, setEvaluations] = useState<EvolutionEvaluationListResponse['items']>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listPaging, setListPaging] = useState(false);
  const [detailPaging, setDetailPaging] = useState(false);
  const [evaluationCursor, setEvaluationCursor] = useState<EvolutionEvaluationListResponse['nextCursor']>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EvolutionEvaluationDetailResponse | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [agentId, setAgentId] = useState('');
  const [sourceMode, setSourceMode] = useState<'EXACT' | 'ANY'>('EXACT');
  const [sourceId, setSourceId] = useState('');
  const [budget, setBudget] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const [shownNudge, setShownNudge] = useState<{
    candidateId: string;
    evaluationId: string;
    promptRevision: number;
    presentationId: string;
  } | null>(null);
  const [nudgeFeedbackSent, setNudgeFeedbackSent] = useState(false);
  const selectedRef = useRef<string | null>(null);
  const refreshEpochRef = useRef(refreshEpoch);
  const listGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const nudgeRef = useRef<HTMLDivElement | null>(null);
  const acknowledgedNudge = useRef<string | null>(null);
  selectedRef.current = selectedId;
  refreshEpochRef.current = refreshEpoch;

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
        setBudget(nextOverview.remoteAttemptBudget);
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
    if (view !== 'EVALUATIONS' && view !== 'HISTORY') return;
    const controller = new AbortController();
    const generation = ++listGeneration.current;
    let current = true;
    setListLoading(true);
    setListPaging(false);
    setEvaluations([]);
    setEvaluationCursor(null);
    void evolutionClient.listEvaluations(undefined, controller.signal, view === 'HISTORY').then(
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
    };
  }, [view, refreshEpoch]);

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null);
      setDetailPaging(false);
      return;
    }
    const id = selectedId;
    const controller = new AbortController();
    const generation = ++detailGeneration.current;
    let current = true;
    setDetail(null);
    setDetailPaging(false);
    void evolutionClient.evaluationDetail(id, -1, controller.signal).then(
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
    };
  }, [selectedId, refreshEpoch]);

  const mutate = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      await refresh().catch(() => undefined);
      setRefreshEpoch((value) => value + 1);
      return true;
    } catch (failure) {
      setError(failure);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const loadMoreEvaluations = async () => {
    if (evaluationCursor === null || listPaging) return;
    const generation = listGeneration.current;
    const requestEpoch = refreshEpoch;
    setListPaging(true);
    try {
      const page = await evolutionClient.listEvaluations(evaluationCursor, undefined, view === 'HISTORY');
      if (listGeneration.current === generation && refreshEpochRef.current === requestEpoch) {
        setEvaluations((previous) => [...previous, ...page.items]);
        setEvaluationCursor(page.nextCursor);
      }
    } catch (failure) {
      if (listGeneration.current === generation && refreshEpochRef.current === requestEpoch) setError(failure);
    } finally {
      if (listGeneration.current === generation && refreshEpochRef.current === requestEpoch) setListPaging(false);
    }
  };

  const loadMoreUnits = async () => {
    if (selectedId === null || detail?.nextOrdinal === null || detail === null || detailPaging) return;
    const id = selectedId;
    const generation = detailGeneration.current;
    const requestEpoch = refreshEpoch;
    setDetailPaging(true);
    try {
      const page = await evolutionClient.evaluationDetail(id, detail.nextOrdinal);
      if (detailGeneration.current === generation && selectedRef.current === id && refreshEpochRef.current === requestEpoch) {
        setDetail({ ...page, units: [...detail.units, ...page.units] });
      }
    } catch (failure) {
      if (detailGeneration.current === generation && refreshEpochRef.current === requestEpoch) setError(failure);
    } finally {
      if (detailGeneration.current === generation && refreshEpochRef.current === requestEpoch) setDetailPaging(false);
    }
  };

  const nudgeDisplay = overview?.nudge ?? shownNudge;

  return (
    <div className={primitives.pageStack} data-page-stack>
      <PageHeader eyebrow={eyebrow} title={title} displayTitle={displayTitle} description={label('description')} />
      {loading ? <p role="status">{label('loading')}</p> : null}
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
              listGeneration.current += 1;
              detailGeneration.current += 1;
              setView(item);
              setSelectedId(null);
              setLoadError(false);
            }}
          >
            {label(item === 'DISCOVERY' ? 'viewDiscovery' : item === 'EVALUATIONS' ? 'viewEvaluations' : item === 'ACTIVE' ? 'viewActive' : 'viewHistory')}
          </button>
        ))}
      </nav>
      {view === 'DISCOVERY' ? (
        <>
          <section className={primitives.surfaceCard} aria-labelledby="improvement-current-summary">
            <h2 id="improvement-current-summary">{label('activePolicy')}</h2>
            <p>{overview?.policy?.state === 'ACTIVE' ? label('learnedPolicy') : label('baselinePolicy')}</p>
            {overview?.policy?.observationState ? (
              <p>
                {label('observation')}: {overview.policy.observationState}
              </p>
            ) : null}
            {overview?.nudge ? (
              <button
                type="button"
                onClick={() => {
                  setSelectedId(overview.nudge!.evaluationId);
                  setView('EVALUATIONS');
                }}
              >
                {label('details')}
              </button>
            ) : null}
          </section>
          {overview?.enabled && nudgeDisplay ? (
            <div ref={nudgeRef} className={primitives.surfaceCard}>
              <p>{label('candidateNudge')}</p>
              <button
                type="button"
                onClick={() => {
                  setSelectedId(nudgeDisplay.evaluationId);
                  setView('EVALUATIONS');
                }}
              >
                {label('details')}
              </button>
              {shownNudge?.candidateId !== nudgeDisplay.candidateId ||
              shownNudge?.promptRevision !== nudgeDisplay.promptRevision ||
              nudgeFeedbackSent ? null : (
                <div className={styles.actions}>
                  {(['USEFUL', 'TOO_FREQUENT'] as const).map((rating) => (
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
                          if (saved) setNudgeFeedbackSent(true);
                        });
                      }}
                    >
                      {label(rating === 'USEFUL' ? 'nudgeUseful' : 'nudgeTooFrequent')}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : null}
          <section className={primitives.surfaceCard} aria-labelledby="improvement-programme">
            <h2 id="improvement-programme">{label('programme')}</h2>
            {overview === null ? null : (
              <p>
                <StatusBadge tone={overview.enabled ? 'healthy' : 'neutral'}>{overview.enabled ? label('enabled') : label('disabled')}</StatusBadge>
              </p>
            )}
            <p className={primitives.hint}>{label('localOnly')}</p>
            {overview?.scanErrorCode ? (
              <p role="alert">
                {label('analysisPaused')} {overview.scanErrorCode}
              </p>
            ) : null}
            <label className={styles.field}>
              <span>{label('remoteBudget')}</span>
              <input type="number" min={0} max={20} value={budget} disabled={busy} onChange={(event) => setBudget(Number(event.target.value))} />
            </label>
            {overview === null ? null : (
              <div className={styles.actions}>
                {overview.enabled && budget !== overview.remoteAttemptBudget ? (
                  <button
                    type="button"
                    disabled={busy || !Number.isInteger(budget) || budget < 0 || budget > 20}
                    onClick={() =>
                      void mutate(() =>
                        evolutionClient.configure({
                          commandId: crypto.randomUUID(),
                          expectedRevision: overview.revision,
                          enabled: true,
                          remoteAttemptBudget: budget,
                        }),
                      )
                    }
                  >
                    {label('saveBudget')}
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={busy || (!overview.enabled && (!Number.isInteger(budget) || budget < 0 || budget > 20))}
                  onClick={() =>
                    void mutate(() =>
                      evolutionClient.configure({
                        commandId: crypto.randomUUID(),
                        expectedRevision: overview.revision,
                        enabled: !overview.enabled,
                        remoteAttemptBudget: overview.enabled ? 0 : budget,
                      }),
                    )
                  }
                >
                  {overview.enabled ? label('stop') : label('enable')}
                </button>
              </div>
            )}
          </section>

          <section className={primitives.surfaceCard} aria-labelledby="improvement-grant">
            <h2 id="improvement-grant">{label('grantTitle')}</h2>
            <p className={primitives.hint}>{label('grantExplanation')}</p>
            <label className={styles.field}>
              <span>{label('grantAgent')}</span>
              <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
                <option value="">{label('choosePrompt')}</option>
                {agents.map((agent) => (
                  <option key={agent.provider.agentRegistrationId} value={agent.provider.agentRegistrationId}>
                    {agent.displayName}
                  </option>
                ))}
              </select>
            </label>
            <div className={styles.radioGroup} role="group" aria-label={label('grantTitle')}>
              <label>
                <input type="radio" name="improvement-source-scope" checked={sourceMode === 'EXACT'} onChange={() => setSourceMode('EXACT')} />{' '}
                {label('grantSource')}
              </label>
              <label>
                <input type="radio" name="improvement-source-scope" checked={sourceMode === 'ANY'} onChange={() => setSourceMode('ANY')} />{' '}
                {label('grantAllSources')}
              </label>
            </div>
            {sourceMode === 'EXACT' ? (
              <label className={styles.field}>
                <span>{label('grantSourceId')}</span>
                <input value={sourceId} onChange={(event) => setSourceId(event.target.value)} />
              </label>
            ) : null}
            <button
              type="button"
              disabled={busy || overview?.programmeId === null || overview === null || agentId === '' || (sourceMode === 'EXACT' && sourceId.trim() === '')}
              onClick={() => {
                if (overview?.programmeId === null || overview === null) return;
                void mutate(() =>
                  evolutionClient.grant({
                    programmeId: overview.programmeId!,
                    agentRegistrationId: agentId,
                    sourceScope: sourceMode === 'ANY' ? { mode: 'ANY' } : { mode: 'EXACT', sourceId: sourceId.trim() },
                  }),
                );
              }}
            >
              {label('grantAction')}
            </button>
          </section>
        </>
      ) : null}
      {view === 'ACTIVE' ? <ActiveView overview={overview} busy={busy} label={label} mutate={mutate} /> : null}
      {view === 'EVALUATIONS' || view === 'HISTORY' ? (
        <>
          <section className={primitives.surfaceCard} aria-labelledby="improvement-evaluations">
            <h2 id="improvement-evaluations">{label(view === 'HISTORY' ? 'history' : 'evaluations')}</h2>
            {listLoading ? <p role="status">{label('loading')}</p> : null}
            {evaluations.length === 0 ? (
              !listLoading && !loadError ? (
                <p>{label('noEvaluations')}</p>
              ) : null
            ) : (
              <ul className={styles.list}>
                {evaluations.map((evaluation) => (
                  <li key={evaluation.evaluationId}>
                    <button
                      type="button"
                      aria-current={selectedId === evaluation.evaluationId ? 'true' : undefined}
                      onClick={() => setSelectedId(evaluation.evaluationId)}
                    >
                      {label('details')} · {evaluation.state in stateKey ? label(stateKey[evaluation.state as keyof typeof stateKey]) : evaluation.state}
                    </button>
                    <span className={styles.identity}>{evaluation.evaluationId}</span>
                  </li>
                ))}
              </ul>
            )}
            {evaluationCursor === null ? null : (
              <button type="button" disabled={listPaging} onClick={() => void loadMoreEvaluations()}>
                {label('more')}
              </button>
            )}
          </section>

          {detail === null ? null : (
            <EvaluationDetail
              detail={detail}
              drafts={drafts}
              setDrafts={setDrafts}
              busy={busy}
              detailPaging={detailPaging}
              loadMoreUnits={loadMoreUnits}
              overview={overview}
              mutate={mutate}
              label={label}
            />
          )}
        </>
      ) : null}
    </div>
  );
}

type Label = (key: Parameters<typeof evolutionText>[0]) => string;
type Mutate = (operation: () => Promise<unknown>) => Promise<boolean>;

function ActiveView({ overview, busy, label, mutate }: { overview: EvolutionOverviewResponse | null; busy: boolean; label: Label; mutate: Mutate }) {
  return (
    <>
      <section className={primitives.surfaceCard} aria-labelledby="improvement-active">
        <h2 id="improvement-active">{label('activePolicy')}</h2>
        <p>{overview?.policy?.state === 'ACTIVE' ? label('learnedPolicy') : label('baselinePolicy')}</p>
        {overview?.policy?.activeEvaluationId ? <p className={styles.identity}>{overview.policy.activeEvaluationId}</p> : null}
        {overview?.policy?.observationState ? (
          <p>
            {label('observation')}: {overview.policy.observationState}
          </p>
        ) : null}
        {overview?.policy?.reasonCode ? <p>{overview.policy.reasonCode}</p> : null}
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
            <p className={primitives.hint}>{label('requalifyExplanation')}</p>
            <button
              type="button"
              disabled={busy || !overview.enabled}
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

function EvaluationDetail({
  detail,
  drafts,
  setDrafts,
  busy,
  detailPaging,
  loadMoreUnits,
  overview,
  mutate,
  label,
}: {
  detail: EvolutionEvaluationDetailResponse;
  drafts: Record<string, Draft>;
  setDrafts: Dispatch<SetStateAction<Record<string, Draft>>>;
  busy: boolean;
  detailPaging: boolean;
  loadMoreUnits: () => Promise<void>;
  overview: EvolutionOverviewResponse | null;
  mutate: Mutate;
  label: Label;
}) {
  const selectedState = detail.evaluation.state;
  const candidateBudget = optionalBudget(detail.evaluation.bundle);
  return (
    <section className={primitives.surfaceCard} aria-labelledby="improvement-detail">
      <h2 id="improvement-detail">
        {label('blindTitle')} · {selectedState && selectedState in stateKey ? label(stateKey[selectedState as keyof typeof stateKey]) : selectedState}
      </h2>
      <p className={primitives.hint}>{label(detail.evaluation.intent === 'RENEW_ACTIVE' ? 'renewalExplanation' : 'blindExplanation')}</p>
      {detail.units.map((unit) => {
        const key = `${detail.evaluation.evaluationId}:${unit.unitId}`;
        const renewal = detail.evaluation.intent === 'RENEW_ACTIVE';
        const draft = drafts[key] ?? { choice: unit.acceptabilityChoice ?? unit.choice ?? '', note: '' };
        return (
          <article className={styles.unit} key={key}>
            <h3>
              {unit.split === 'TRAINING' ? label('training') : label('verification')} · {unit.ordinal + 1}
            </h3>
            {renewal ? (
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
            {unit.candidateSide === null ? null : <p>{unit.candidateSide === 'LEFT' ? label('candidateLeft') : label('candidateRight')}</p>}
            {selectedState !== 'AWAITING_JUDGMENT' || unit.leftContent === null || (!renewal && unit.rightContent === null) ? null : (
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
      {selectedState !== 'PASS' ||
      candidateBudget === null ||
      detail.evaluation.baselineBudgetPercent === null ||
      overview?.policy === null ||
      overview === null ? null : (
        <div className={styles.approval}>
          <h3>{label('candidate')}</h3>
          {detail.evaluation.intent === 'RENEW_ACTIVE' ? (
            <p>{label('renewalExplanation')}</p>
          ) : (
            <p>
              {label('baseBudget')}: {detail.evaluation.baselineBudgetPercent}% → {label('newBudget')}: {candidateBudget}%
            </p>
          )}
          <button
            type="button"
            disabled={busy || !overview.enabled || overview.policy.activeEvaluationId === detail.evaluation.evaluationId}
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
      ['AWAITING_JUDGMENT', 'PASS'].includes(detail.evaluation.state) &&
      detail.evaluation.candidateId !== overview.policy.activeCandidateId &&
      overview.shadow === null ? (
        <button
          type="button"
          disabled={busy || !overview.enabled}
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
