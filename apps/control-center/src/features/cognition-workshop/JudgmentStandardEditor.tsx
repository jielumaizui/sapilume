import type { JudgmentStandardViewResponse } from '@sapilume/core/control-center/judgment-contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { judgmentClient } from '../../api/judgment-client';
import { type Locale, translate as translateGlobal } from '../../i18n';
import {
  JUDGMENT_EVIDENCE_ROLE_LABEL_KEYS,
  JUDGMENT_MOVE_LABEL_KEYS,
  JUDGMENT_RELATION_LABEL_KEYS,
  JUDGMENT_SOURCE_KIND_LABEL_KEYS,
  translateJudgmentStandard as t,
} from '../../i18n/judgment-standard';
import styles from './judgment-standard-editor.module.css';

type MoveKind = 'CHECK' | 'COMPARE' | 'SEEK_COUNTEREVIDENCE' | 'REQUIRE_CONDITION' | 'ABSTAIN' | 'ESCALATE';
type EvidenceRole = 'SUPPORT' | 'CHALLENGE' | 'MISSING_CONDITION';
type SourceKind = 'AGENT_CONVERSATION' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | 'WEB' | 'CAPABILITY_OUTPUT';
type Relation = 'REFINES' | 'NARROWS' | 'SUPERSEDES';

interface MoveDraft {
  readonly kind: MoveKind;
  readonly prompt: string;
  readonly materiality: 'REQUIRED' | 'OPTIONAL';
}

interface EvidenceDraft {
  readonly role: EvidenceRole;
  readonly description: string;
  readonly sourceKinds: readonly SourceKind[];
  readonly minIndependentGroups: number;
  readonly requiresObjectiveObservation: boolean;
}

interface EditorDraft {
  readonly normativeText: string;
  readonly decisionDomain: string;
  readonly situationSummary: string;
  readonly requiredCues: string;
  readonly excludedCues: string;
  readonly moves: readonly MoveDraft[];
  readonly evidence: readonly EvidenceDraft[];
  readonly applicabilitySummary: string;
  readonly activities: string;
  readonly objects: string;
  readonly toolsTechnologies: string;
  readonly environments: string;
  readonly audiences: string;
  readonly recommendedObservation: string;
  readonly materialApplicabilityCovered: boolean;
  readonly relation: Relation;
}

const MOVE_KINDS: readonly MoveKind[] = ['CHECK', 'COMPARE', 'SEEK_COUNTEREVIDENCE', 'REQUIRE_CONDITION', 'ABSTAIN', 'ESCALATE'];
const EVIDENCE_ROLES: readonly EvidenceRole[] = ['SUPPORT', 'CHALLENGE', 'MISSING_CONDITION'];
const SOURCE_KINDS: readonly SourceKind[] = ['USER_COMMAND', 'FILE', 'AGENT_CONVERSATION', 'VERIFIED_OBSERVATION', 'WEB', 'CAPABILITY_OUTPUT'];
const APPLICABILITY_LABELS = {
  activities: 'judgmentActivities',
  objects: 'judgmentObjects',
  toolsTechnologies: 'judgmentTools',
  environments: 'judgmentEnvironments',
  audiences: 'judgmentAudiences',
} as const;

function rows(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/\r?\n/u)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ];
}

function joined(values: readonly string[]): string {
  return values.join('\n');
}

function draftFor(standard?: JudgmentStandardViewResponse): EditorDraft {
  if (standard === undefined) {
    return {
      normativeText: '',
      decisionDomain: '',
      situationSummary: '',
      requiredCues: '',
      excludedCues: '',
      moves: [{ kind: 'CHECK', prompt: '', materiality: 'REQUIRED' }],
      evidence: [{ role: 'SUPPORT', description: '', sourceKinds: ['USER_COMMAND'], minIndependentGroups: 1, requiresObjectiveObservation: false }],
      applicabilitySummary: '',
      activities: '',
      objects: '',
      toolsTechnologies: '',
      environments: '',
      audiences: '',
      recommendedObservation: '',
      materialApplicabilityCovered: false,
      relation: 'SUPERSEDES',
    };
  }
  return {
    normativeText: standard.normativeText,
    decisionDomain: standard.payload.trigger.decisionDomain,
    situationSummary: standard.payload.trigger.situationSummary,
    requiredCues: joined(standard.payload.trigger.requiredCues),
    excludedCues: joined(standard.payload.trigger.excludedCues),
    moves: standard.payload.judgmentMoves,
    evidence: standard.payload.evidenceRequirements.map((requirement) => ({
      role: requirement.role,
      description: requirement.description,
      sourceKinds: requirement.acceptableSourceKindIds,
      minIndependentGroups: requirement.minIndependentGroups,
      requiresObjectiveObservation: requirement.requiresObjectiveObservation,
    })),
    applicabilitySummary: standard.payload.applicability.summary,
    activities: joined(standard.payload.applicability.activities),
    objects: joined(standard.payload.applicability.objects),
    toolsTechnologies: joined(standard.payload.applicability.toolsTechnologies),
    environments: joined(standard.payload.applicability.environments),
    audiences: joined(standard.payload.applicability.audiences),
    recommendedObservation: standard.payload.recommendedObservation ?? '',
    materialApplicabilityCovered: standard.materialApplicabilityCovered,
    relation: 'SUPERSEDES',
  };
}

export function JudgmentStandardEditor({
  locale,
  initial,
  onSaved,
  onSettingsChanged,
}: {
  readonly locale: Locale;
  readonly initial?: JudgmentStandardViewResponse;
  readonly onSaved?: (standard: JudgmentStandardViewResponse) => void;
  readonly onSettingsChanged?: () => void;
}) {
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof judgmentClient.settings>> | null>(null);
  const [draft, setDraft] = useState(() => draftFor(initial));
  const [saved, setSaved] = useState<JudgmentStandardViewResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const pendingCommand = useRef<{ readonly key: string; readonly id: string } | null>(null);
  const current = saved ?? initial;
  const enabled = settings?.p5Enabled === true && settings.judgmentStandardFormationEnabled;

  useEffect(() => {
    setDraft(draftFor(initial));
    setSaved(null);
    pendingCommand.current = null;
  }, [initial]);

  useEffect(() => {
    const controller = new AbortController();
    void judgmentClient.settings(controller.signal).then(setSettings, (failure) => {
      if (!controller.signal.aborted) setError(failure);
    });
    return () => controller.abort();
  }, []);

  const valid = useMemo(() => {
    const requiredCues = rows(draft.requiredCues);
    const excludedCues = rows(draft.excludedCues);
    const applicabilityRows = [draft.activities, draft.objects, draft.toolsTechnologies, draft.environments, draft.audiences].map(rows);
    return (
      draft.normativeText.trim().length > 0 &&
      draft.normativeText.trim().length <= 4_000 &&
      draft.decisionDomain.trim().length > 0 &&
      draft.decisionDomain.trim().length <= 128 &&
      draft.situationSummary.trim().length > 0 &&
      draft.situationSummary.trim().length <= 512 &&
      requiredCues.length > 0 &&
      requiredCues.length <= 8 &&
      requiredCues.every((cue) => cue.length <= 128) &&
      excludedCues.length <= 8 &&
      excludedCues.every((cue) => cue.length <= 128) &&
      draft.moves.length >= 1 &&
      draft.moves.length <= 8 &&
      draft.moves.every((move) => move.prompt.trim().length > 0) &&
      draft.evidence.length >= 1 &&
      draft.evidence.length <= 8 &&
      draft.evidence.every(
        (requirement) =>
          requirement.description.trim().length > 0 &&
          requirement.description.trim().length <= 512 &&
          requirement.sourceKinds.length > 0 &&
          Number.isInteger(requirement.minIndependentGroups) &&
          requirement.minIndependentGroups >= 1 &&
          requirement.minIndependentGroups <= 5,
      ) &&
      draft.applicabilitySummary.trim().length > 0 &&
      draft.applicabilitySummary.trim().length <= 512 &&
      applicabilityRows.every((values) => values.length <= 16 && values.every((value) => value.length <= 128)) &&
      draft.recommendedObservation.trim().length <= 512
    );
  }, [draft]);

  const enable = async () => {
    if (settings === null) return;
    setBusy(true);
    setError(null);
    try {
      setSettings(
        await judgmentClient.configure({
          p5Enabled: true,
          judgmentStandardFormationEnabled: true,
          expectedP5Revision: settings.p5Revision,
          expectedJudgmentStandardFormationRevision: settings.judgmentStandardFormationRevision,
        }),
      );
      onSettingsChanged?.();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (!valid || settings === null || !enabled) return;
    setBusy(true);
    setError(null);
    try {
      const commandBody = {
        normativeText: draft.normativeText.trim(),
        payload: {
          trigger: {
            decisionDomain: draft.decisionDomain.trim(),
            situationSummary: draft.situationSummary.trim(),
            requiredCues: rows(draft.requiredCues),
            excludedCues: rows(draft.excludedCues),
          },
          judgmentMoves: draft.moves.map((move) => ({ ...move, prompt: move.prompt.trim() })),
          evidenceRequirements: draft.evidence.map((requirement) => ({
            role: requirement.role,
            description: requirement.description.trim(),
            acceptableSourceKindIds: [...requirement.sourceKinds],
            minIndependentGroups: requirement.minIndependentGroups,
            requiresObjectiveObservation: requirement.requiresObjectiveObservation,
          })),
          applicability: {
            summary: draft.applicabilitySummary.trim(),
            activities: rows(draft.activities),
            objects: rows(draft.objects),
            toolsTechnologies: rows(draft.toolsTechnologies),
            environments: rows(draft.environments),
            audiences: rows(draft.audiences),
          },
          recommendedObservation: draft.recommendedObservation.trim() || null,
        },
        temporalValidity: current === undefined ? ({ kind: 'STANDING' } as const) : current.temporalValidity,
        materialApplicabilityCovered: draft.materialApplicabilityCovered,
        expectedP5Revision: settings.p5Revision,
        expectedJudgmentStandardFormationRevision: settings.judgmentStandardFormationRevision,
        expectedRestoreEpoch: settings.restoreEpoch,
      };
      const commandKey = JSON.stringify({
        cognitionId: current?.cognitionId ?? null,
        expectedRevisionId: current?.revisionId ?? null,
        relation: current === undefined ? null : draft.relation,
        commandBody,
      });
      const commandId = pendingCommand.current?.key === commandKey ? pendingCommand.current.id : `judgment-standard-${crypto.randomUUID()}`;
      pendingCommand.current = { key: commandKey, id: commandId };
      const command = { commandId, ...commandBody };
      const result =
        current === undefined
          ? await judgmentClient.create(command)
          : await judgmentClient.correct(current.cognitionId, {
              ...command,
              expectedRevisionId: current.revisionId,
              relation: draft.relation,
            });
      pendingCommand.current = null;
      setSaved(result.standard);
      onSaved?.(result.standard);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const setMove = (index: number, value: MoveDraft) =>
    setDraft((state) => ({ ...state, moves: state.moves.map((move, offset) => (offset === index ? value : move)) }));
  const setEvidence = (index: number, value: EvidenceDraft) =>
    setDraft((state) => ({ ...state, evidence: state.evidence.map((requirement, offset) => (offset === index ? value : requirement)) }));

  return (
    <section className={styles.panel} aria-labelledby={`judgment-editor-${current?.cognitionId ?? 'new'}`}>
      <header>
        <h2 id={`judgment-editor-${current?.cognitionId ?? 'new'}`}>{t('judgmentEditorTitle', locale)}</h2>
        <p>{t('judgmentEditorDescription', locale)}</p>
      </header>
      {settings === null && error === null ? <p role="status">{translateGlobal('cognitionLoading', locale)}</p> : null}
      {settings !== null && !enabled ? (
        <div className={styles.notice}>
          <p>{t('judgmentDisabled', locale)}</p>
          <button type="button" disabled={busy} onClick={() => void enable()}>
            {t('judgmentEnable', locale)}
          </button>
        </div>
      ) : null}
      {enabled ? (
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label className={styles.wide}>
            {t('judgmentNormativeText', locale)}
            <textarea required maxLength={4000} value={draft.normativeText} onChange={(event) => setDraft({ ...draft, normativeText: event.target.value })} />
          </label>
          <label>
            {t('judgmentDomain', locale)}
            <input required maxLength={128} value={draft.decisionDomain} onChange={(event) => setDraft({ ...draft, decisionDomain: event.target.value })} />
          </label>
          <label>
            {t('judgmentSituation', locale)}
            <input required maxLength={512} value={draft.situationSummary} onChange={(event) => setDraft({ ...draft, situationSummary: event.target.value })} />
          </label>
          <label>
            {t('judgmentRequiredCues', locale)}
            <textarea required maxLength={1032} value={draft.requiredCues} onChange={(event) => setDraft({ ...draft, requiredCues: event.target.value })} />
          </label>
          <label>
            {t('judgmentExcludedCues', locale)}
            <textarea maxLength={1032} value={draft.excludedCues} onChange={(event) => setDraft({ ...draft, excludedCues: event.target.value })} />
          </label>

          <fieldset className={styles.wide}>
            <legend>{t('judgmentMoves', locale)}</legend>
            {draft.moves.map((move, index) => (
              <div className={styles.row} key={index}>
                <label>
                  {t('judgmentMoveKind', locale)}
                  <select value={move.kind} onChange={(event) => setMove(index, { ...move, kind: event.target.value as MoveKind })}>
                    {MOVE_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {t(JUDGMENT_MOVE_LABEL_KEYS[kind], locale)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('judgmentMovePrompt', locale)}
                  <input required maxLength={512} value={move.prompt} onChange={(event) => setMove(index, { ...move, prompt: event.target.value })} />
                </label>
                <label>
                  {t('judgmentMateriality', locale)}
                  <select
                    value={move.materiality}
                    onChange={(event) => setMove(index, { ...move, materiality: event.target.value as MoveDraft['materiality'] })}
                  >
                    <option value="REQUIRED">{t('judgmentRequired', locale)}</option>
                    <option value="OPTIONAL">{t('judgmentOptional', locale)}</option>
                  </select>
                </label>
                {draft.moves.length === 1 ? null : (
                  <button type="button" onClick={() => setDraft({ ...draft, moves: draft.moves.filter((_, offset) => offset !== index) })}>
                    {t('judgmentRemoveMove', locale)}
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              disabled={draft.moves.length >= 8}
              onClick={() => setDraft({ ...draft, moves: [...draft.moves, { kind: 'CHECK', prompt: '', materiality: 'REQUIRED' }] })}
            >
              {t('judgmentAddMove', locale)}
            </button>
          </fieldset>

          <fieldset className={styles.wide}>
            <legend>{t('judgmentEvidenceRequirements', locale)}</legend>
            {draft.evidence.map((requirement, index) => (
              <div className={styles.row} key={index}>
                <label>
                  {t('judgmentEvidenceRole', locale)}
                  <select value={requirement.role} onChange={(event) => setEvidence(index, { ...requirement, role: event.target.value as EvidenceRole })}>
                    {EVIDENCE_ROLES.map((role) => (
                      <option key={role} value={role}>
                        {t(JUDGMENT_EVIDENCE_ROLE_LABEL_KEYS[role], locale)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('judgmentEvidenceDescription', locale)}
                  <input
                    required
                    maxLength={512}
                    value={requirement.description}
                    onChange={(event) => setEvidence(index, { ...requirement, description: event.target.value })}
                  />
                </label>
                <fieldset className={styles.sourceKinds}>
                  <legend>{t('judgmentSourceKinds', locale)}</legend>
                  {SOURCE_KINDS.map((kind) => (
                    <label key={kind}>
                      <input
                        type="checkbox"
                        checked={requirement.sourceKinds.includes(kind)}
                        onChange={(event) =>
                          setEvidence(index, {
                            ...requirement,
                            sourceKinds: event.target.checked ? [...requirement.sourceKinds, kind] : requirement.sourceKinds.filter((value) => value !== kind),
                          })
                        }
                      />
                      {t(JUDGMENT_SOURCE_KIND_LABEL_KEYS[kind], locale)}
                    </label>
                  ))}
                </fieldset>
                <label>
                  {t('judgmentIndependentGroups', locale)}
                  <input
                    type="number"
                    min={1}
                    max={5}
                    value={requirement.minIndependentGroups}
                    onChange={(event) => setEvidence(index, { ...requirement, minIndependentGroups: Number(event.target.value) })}
                  />
                </label>
                <label className={styles.checkbox}>
                  <input
                    type="checkbox"
                    checked={requirement.requiresObjectiveObservation}
                    onChange={(event) => setEvidence(index, { ...requirement, requiresObjectiveObservation: event.target.checked })}
                  />
                  {t('judgmentObjectiveObservation', locale)}
                </label>
                {draft.evidence.length === 1 ? null : (
                  <button type="button" onClick={() => setDraft({ ...draft, evidence: draft.evidence.filter((_, offset) => offset !== index) })}>
                    {t('judgmentRemoveEvidence', locale)}
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              disabled={draft.evidence.length >= 8}
              onClick={() =>
                setDraft({
                  ...draft,
                  evidence: [
                    ...draft.evidence,
                    { role: 'SUPPORT', description: '', sourceKinds: ['USER_COMMAND'], minIndependentGroups: 1, requiresObjectiveObservation: false },
                  ],
                })
              }
            >
              {t('judgmentAddEvidence', locale)}
            </button>
          </fieldset>

          <fieldset className={`${styles.scope} ${styles.wide}`}>
            <legend>{t('judgmentApplicability', locale)}</legend>
            <label>
              {t('judgmentApplicabilitySummary', locale)}
              <input
                required
                maxLength={512}
                value={draft.applicabilitySummary}
                onChange={(event) => setDraft({ ...draft, applicabilitySummary: event.target.value })}
              />
            </label>
            {(['activities', 'objects', 'toolsTechnologies', 'environments', 'audiences'] as const).map((field) => (
              <label key={field}>
                {t(APPLICABILITY_LABELS[field], locale)}
                <textarea maxLength={2048} value={draft[field]} onChange={(event) => setDraft({ ...draft, [field]: event.target.value })} />
              </label>
            ))}
          </fieldset>
          <label className={styles.wide}>
            {t('judgmentObservation', locale)}
            <textarea
              maxLength={512}
              value={draft.recommendedObservation}
              onChange={(event) => setDraft({ ...draft, recommendedObservation: event.target.value })}
            />
          </label>
          <label className={`${styles.checkbox} ${styles.wide}`}>
            <input
              type="checkbox"
              checked={draft.materialApplicabilityCovered}
              onChange={(event) => setDraft({ ...draft, materialApplicabilityCovered: event.target.checked })}
            />
            {t('judgmentMaterialCovered', locale)}
          </label>
          {current === undefined ? null : (
            <label>
              {t('judgmentRevisionRelation', locale)}
              <select value={draft.relation} onChange={(event) => setDraft({ ...draft, relation: event.target.value as Relation })}>
                {(['REFINES', 'NARROWS', 'SUPERSEDES'] as const).map((relation) => (
                  <option key={relation} value={relation}>
                    {t(JUDGMENT_RELATION_LABEL_KEYS[relation], locale)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button className="primary" type="submit" disabled={busy || !valid}>
            {t(current === undefined ? 'judgmentCreate' : 'judgmentCorrect', locale)}
          </button>
        </form>
      ) : null}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      {saved === null ? null : (
        <p role="status">
          {t('judgmentSaved', locale)} {t(saved.projection.baseMaturity === 'ESTABLISHED' ? 'judgmentEstablished' : 'judgmentTentative', locale)}
        </p>
      )}
    </section>
  );
}
