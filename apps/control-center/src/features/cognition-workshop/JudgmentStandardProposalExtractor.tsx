import { COGNITION_COMMAND_TARGET_REFS_MAX, type BrowserCognitionCommandResponse } from '@sapilume/core/control-center/workshop-contract';
import type { SourceDetailResponse, SourceLibraryResponse } from '@sapilume/core/control-center/sources-contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { judgmentClient } from '../../api/judgment-client';
import { sourcesClient } from '../../api/sources-client';
import { workshopClient } from '../../api/workshop-client';
import type { Locale } from '../../i18n';
import { JUDGMENT_SOURCE_ROLE_LABEL_KEYS, translateJudgmentStandard as t } from '../../i18n/judgment-standard';
import { observeDurableOperation } from '../durable-operation-observation';
import styles from './judgment-standard-editor.module.css';

interface SelectedEvidence {
  readonly evidenceSpanId: string;
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly role: SourceDetailResponse['spans'][number]['role'];
  readonly quote: string;
}

const text = {
  title: { zh: '从来源形成标准提案', en: 'Form a standard proposal from Sources' },
  description: {
    zh: '选择本地证据片段，使用判断标准专用模型权限形成结构化提案。提案只进入认知工坊，不会自动成为当前标准。',
    en:
      'Select exact local evidence spans and use the judgment-standard model permission to form a structured proposal. ' +
      'The proposal stays in Workshop and never becomes a current standard automatically.',
  },
  disabled: { zh: '请先启用判断标准。', en: 'Enable judgment standards first.' },
  source: { zh: '来源', en: 'Source' },
  chooseSource: { zh: '选择来源', en: 'Choose a Source' },
  selected: { zh: '已选证据', en: 'Selected evidence' },
  noneSelected: { zh: '尚未选择证据。', en: 'No evidence selected.' },
  structuralGate: {
    zh: '结构门需要至少 3 个独立情节和 2 个来源组；不足时提案仍会诚实标记为不可准入。',
    en: 'The structural gate needs at least 3 independent episodes and 2 provenance groups; an insufficient proposal remains visibly ineligible.',
  },
  loadMoreSources: { zh: '加载更多来源', en: 'Load more Sources' },
  loadMoreEvidence: { zh: '加载更多证据', en: 'Load more evidence' },
  extract: { zh: '形成结构化提案', en: 'Form structured proposal' },
  remove: { zh: '移除', en: 'Remove' },
  processing: { zh: '正在形成提案…', en: 'Forming proposal…' },
  saved: { zh: '提案已保存到认知工坊，等待审阅。', en: 'Proposal saved to Workshop for review.' },
  limited: { zh: '提案已保存，但当前仍不可准入。', en: 'Proposal saved, but it is not currently admissible.' },
  noSources: { zh: '没有可用的本地来源。', en: 'No eligible local Sources are available.' },
} as const;

const label = (key: keyof typeof text, locale: Locale): string => text[key][locale];

export function JudgmentStandardProposalExtractor({
  locale,
  revision,
  onSubmitted,
}: {
  readonly locale: Locale;
  readonly revision: number;
  readonly onSubmitted: () => void;
}) {
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof judgmentClient.settings>> | null>(null);
  const [sources, setSources] = useState<SourceLibraryResponse['rows']>([]);
  const [sourceCursor, setSourceCursor] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState('');
  const [detail, setDetail] = useState<SourceDetailResponse | null>(null);
  const [selected, setSelected] = useState<readonly SelectedEvidence[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [result, setResult] = useState<BrowserCognitionCommandResponse | null>(null);
  const lifetime = useRef<{ observer: AbortController | null } | null>(null);
  const pendingSubmission = useRef<{ readonly evidenceRefs: readonly string[]; readonly idempotencyKey: string } | null>(null);

  useEffect(() => {
    const owner = { observer: null as AbortController | null };
    lifetime.current = owner;
    return () => {
      owner.observer?.abort();
      if (lifetime.current === owner) lifetime.current = null;
    };
  }, []);

  useEffect(() => {
    void revision;
    const controller = new AbortController();
    setError(null);
    void Promise.all([judgmentClient.settings(controller.signal), sourcesClient.sources({ limit: 50 }, controller.signal)]).then(
      ([nextSettings, page]) => {
        if (controller.signal.aborted) return;
        setSettings(nextSettings);
        setSources(page.rows.filter((source) => source.lifecycleState === 'ACTIVE'));
        setSourceCursor(page.nextCursor);
      },
      (failure) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [revision]);

  useEffect(() => {
    setDetail(null);
    if (sourceId === '') return undefined;
    const controller = new AbortController();
    setError(null);
    void sourcesClient.sourceDetail(sourceId, { limit: 100 }, controller.signal).then(setDetail, (failure) => {
      if (!controller.signal.aborted) setError(failure);
    });
    return () => controller.abort();
  }, [sourceId]);

  const enabled = settings?.p5Enabled === true && settings.judgmentStandardFormationEnabled;
  const selectedIds = useMemo(() => new Set(selected.map((item) => item.evidenceSpanId)), [selected]);

  const loadMoreSources = async () => {
    if (sourceCursor === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const page = await sourcesClient.sources({ cursor: sourceCursor, limit: 50 });
      setSources((current) => [...current, ...page.rows.filter((source) => source.lifecycleState === 'ACTIVE')]);
      setSourceCursor(page.nextCursor);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const loadMoreEvidence = async () => {
    if (detail?.nextSpanCursor === null || detail === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const page = await sourcesClient.sourceDetail(detail.sourceId, { spanCursor: detail.nextSpanCursor, limit: 100 });
      setDetail({ ...page, spans: [...detail.spans, ...page.spans] });
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const toggle = (span: SourceDetailResponse['spans'][number]) => {
    if (detail === null) return;
    setSelected((current) => {
      if (current.some((item) => item.evidenceSpanId === span.evidenceSpanId)) {
        return current.filter((item) => item.evidenceSpanId !== span.evidenceSpanId);
      }
      if (current.length >= COGNITION_COMMAND_TARGET_REFS_MAX) return current;
      const row = sources.find((source) => source.sourceId === detail.sourceId);
      return [
        ...current,
        {
          evidenceSpanId: span.evidenceSpanId,
          sourceId: detail.sourceId,
          sourceLabel: row?.displayName ?? detail.sourceId,
          role: span.role,
          quote: span.quote,
        },
      ];
    });
  };

  const submit = async () => {
    if (!enabled || selected.length === 0 || busy) return;
    const owner = lifetime.current;
    if (owner === null) return;
    setBusy(true);
    setError(null);
    setResult(null);
    const evidenceRefs = selected.map((item) => item.evidenceSpanId);
    const pending = pendingSubmission.current;
    const idempotencyKey =
      pending !== null &&
      pending.evidenceRefs.length === evidenceRefs.length &&
      pending.evidenceRefs.every((evidenceSpanId, index) => evidenceSpanId === evidenceRefs[index])
        ? pending.idempotencyKey
        : `judgment-standard-extraction-${crypto.randomUUID()}`;
    pendingSubmission.current = { evidenceRefs, idempotencyKey };
    const command = {
      operation: 'DISTILL' as const,
      commandText: 'Extract a judgment-standard proposal from the selected exact evidence.',
      evidenceRefs,
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION' as const,
      idempotencyKey,
    };
    try {
      let receipt = await workshopClient.submitCognitionCommand(command);
      if (lifetime.current !== owner) return;
      if (receipt.outcome === 'PROCESSING') {
        const controller = new AbortController();
        owner.observer?.abort();
        owner.observer = controller;
        const observed = await observeDurableOperation<BrowserCognitionCommandResponse>({
          signal: controller.signal,
          readReceipt: (signal) => workshopClient.cognitionCommandReceipt(idempotencyKey, signal),
          onTransientError: (failure) => {
            if (lifetime.current === owner) setError(failure);
          },
        });
        if (lifetime.current !== owner) return;
        if (owner.observer === controller) owner.observer = null;
        if (observed.kind !== 'FINAL') {
          setResult(receipt);
          return;
        }
        receipt = observed.receipt;
      }
      setResult(receipt);
      setSelected([]);
      pendingSubmission.current = null;
      onSubmitted();
    } catch (failure) {
      if (lifetime.current === owner) setError(failure);
    } finally {
      if (lifetime.current === owner) setBusy(false);
    }
  };

  return (
    <section className={styles.panel} aria-labelledby="judgment-proposal-extractor-title">
      <header>
        <h2 id="judgment-proposal-extractor-title">{label('title', locale)}</h2>
        <p>{label('description', locale)}</p>
      </header>
      {settings !== null && !enabled ? <p>{label('disabled', locale)}</p> : null}
      {enabled ? (
        <div className={styles.form}>
          <label className={styles.wide}>
            {label('source', locale)}
            <select value={sourceId} disabled={busy} onChange={(event) => setSourceId(event.target.value)}>
              <option value="">{label('chooseSource', locale)}</option>
              {sources.map((source) => (
                <option key={source.sourceId} value={source.sourceId}>
                  {source.displayName ?? source.sourceId}
                </option>
              ))}
            </select>
          </label>
          {sources.length === 0 && sourceCursor === null ? <p className={styles.wide}>{label('noSources', locale)}</p> : null}
          {sourceCursor === null ? null : (
            <button type="button" disabled={busy} onClick={() => void loadMoreSources()}>
              {label('loadMoreSources', locale)}
            </button>
          )}
          {detail === null ? null : (
            <fieldset className={styles.wide}>
              <legend>{detail.organization?.displayName ?? detail.sourceId}</legend>
              {detail.spans.map((span) => (
                <label key={span.evidenceSpanId} className={styles.checkbox}>
                  <input
                    type="checkbox"
                    checked={selectedIds.has(span.evidenceSpanId)}
                    disabled={busy || (!selectedIds.has(span.evidenceSpanId) && selected.length >= COGNITION_COMMAND_TARGET_REFS_MAX)}
                    onChange={() => toggle(span)}
                  />
                  <span>
                    {t(JUDGMENT_SOURCE_ROLE_LABEL_KEYS[span.role], locale)} · {span.quote}
                  </span>
                </label>
              ))}
              {detail.nextSpanCursor === null ? null : (
                <button type="button" disabled={busy} onClick={() => void loadMoreEvidence()}>
                  {label('loadMoreEvidence', locale)}
                </button>
              )}
            </fieldset>
          )}
          <section className={styles.wide} aria-label={label('selected', locale)}>
            <h3>
              {label('selected', locale)} ({selected.length}/{COGNITION_COMMAND_TARGET_REFS_MAX})
            </h3>
            {selected.length === 0 ? (
              <p>{label('noneSelected', locale)}</p>
            ) : (
              <ul>
                {selected.map((item) => (
                  <li key={item.evidenceSpanId}>
                    {item.sourceLabel} · {t(JUDGMENT_SOURCE_ROLE_LABEL_KEYS[item.role], locale)} · {item.quote}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setSelected((current) => current.filter((value) => value.evidenceSpanId !== item.evidenceSpanId))}
                    >
                      {label('remove', locale)}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <p>{label('structuralGate', locale)}</p>
          </section>
          <button type="button" className="primary" disabled={busy || selected.length === 0} onClick={() => void submit()}>
            {busy ? label('processing', locale) : label('extract', locale)}
          </button>
        </div>
      ) : null}
      {result?.outcome === 'PROCESSING' ? <p role="status">{label('processing', locale)}</p> : null}
      {result?.outcome === 'FINAL' ? (
        <p role="status">
          {result.finalResult === 'SAVED_WITH_LIMITS'
            ? label('limited', locale)
            : result.finalResult === 'SAVED'
              ? label('saved', locale)
              : (result.userAction?.[locale] ?? result.detailCode ?? result.finalResult)}
        </p>
      ) : null}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
    </section>
  );
}
