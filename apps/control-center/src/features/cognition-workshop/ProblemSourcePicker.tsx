import type { ProblemSourceRef } from '@sapilume/core/control-center/capability-contract';
import type { SourceDetailResponse, SourceLibraryResponse } from '@sapilume/core/control-center/sources-contract';
import { useEffect, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { sourcesClient } from '../../api/sources-client';
import type { Locale } from '../../i18n';
import styles from './problem-analysis.module.css';

export function ProblemSourcePicker({
  locale,
  selected,
  onChange,
  disabled,
  purpose = 'ANALYSIS',
}: {
  readonly locale: Locale;
  readonly selected: readonly ProblemSourceRef[];
  readonly onChange: (refs: ProblemSourceRef[]) => void;
  readonly disabled: boolean;
  readonly purpose?: 'ANALYSIS' | 'VALIDATION';
}) {
  const [page, setPage] = useState<SourceLibraryResponse | null>(null);
  const [cursor, setCursor] = useState<string | undefined>();
  const [sourceId, setSourceId] = useState('');
  const [spanCursor, setSpanCursor] = useState<string | undefined>();
  const [detail, setDetail] = useState<SourceDetailResponse | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setPage(null);
    setError(null);
    void sourcesClient.sources({ limit: 20, cursor }, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setPage(value);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [cursor]);
  useEffect(() => {
    setDetail(null);
    if (sourceId === '') return;
    const controller = new AbortController();
    void sourcesClient.sourceDetail(sourceId, { limit: 20, spanCursor }, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setDetail(value);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [sourceId, spanCursor]);
  const selectedIds = new Set(selected.map((ref) => ref.evidenceSpanId));
  return (
    <fieldset disabled={disabled} className={styles.sources}>
      <legend>{locale === 'zh' ? '选择已有证据（最多 20 条）' : 'Choose existing evidence (up to 20)'}</legend>
      <label>
        {locale === 'zh' ? '来源' : 'Source'}
        <select
          value={sourceId}
          onChange={(event) => {
            setSourceId(event.target.value);
            setSpanCursor(undefined);
          }}
        >
          <option value="">{locale === 'zh' ? '选择来源' : 'Choose a Source'}</option>
          {page?.rows
            .filter((row) => row.lifecycleState === 'ACTIVE')
            .map((row) => (
              <option key={row.sourceId} value={row.sourceId}>
                {row.displayName ?? `${row.sourceKind} · ${row.receivedAtMs}`}
              </option>
            ))}
        </select>
      </label>
      <div className={styles.actions}>
        <button
          type="button"
          disabled={cursor === undefined}
          onClick={() => {
            setCursor(undefined);
            setSourceId('');
          }}
        >
          {locale === 'zh' ? '来源首页' : 'First Sources page'}
        </button>
        <button
          type="button"
          disabled={page?.nextCursor == null}
          onClick={() => {
            setCursor(page!.nextCursor!);
            setSourceId('');
          }}
        >
          {locale === 'zh' ? '下一页来源' : 'Next Sources page'}
        </button>
      </div>
      {detail?.spans.map((span) => (
        <label key={span.evidenceSpanId} className={styles.evidence}>
          <input
            type="checkbox"
            checked={selectedIds.has(span.evidenceSpanId)}
            disabled={!selectedIds.has(span.evidenceSpanId) && selected.length >= 20}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? [...selected, { sourceId: detail.sourceId, sourceRevisionId: span.sourceRevisionId, evidenceSpanId: span.evidenceSpanId }]
                  : selected.filter((ref) => ref.evidenceSpanId !== span.evidenceSpanId),
              )
            }
          />
          <span>{span.quote.slice(0, 240)}</span>
        </label>
      ))}
      {spanCursor === undefined ? null : (
        <button type="button" onClick={() => setSpanCursor(undefined)}>
          {locale === 'zh' ? '证据首页' : 'First evidence page'}
        </button>
      )}
      {detail?.nextSpanCursor == null ? null : (
        <button type="button" onClick={() => setSpanCursor(detail.nextSpanCursor!)}>
          {locale === 'zh' ? '下一页证据' : 'Next evidence page'}
        </button>
      )}
      <p>
        {purpose === 'VALIDATION'
          ? locale === 'zh'
            ? `已选 ${selected.length} 条开发验证证据。`
            : `${selected.length} development validation spans selected.`
          : locale === 'zh'
            ? `已选 ${selected.length} 条证据。未选材料时只分析你的问题描述。`
            : `${selected.length} evidence spans selected. Without materials, the analysis uses only your question.`}
      </p>
      {selected.length === 0 ? null : (
        <button type="button" onClick={() => onChange([])}>
          {locale === 'zh' ? '清除已选证据' : 'Clear selected evidence'}
        </button>
      )}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
    </fieldset>
  );
}
