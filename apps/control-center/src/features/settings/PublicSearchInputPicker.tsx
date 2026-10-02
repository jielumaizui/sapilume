import type { ExternalSearchAuthorizationResponse } from '@sapilume/core/control-center/judgment-contract';
import type { SourceDetailResponse, SourceLibraryResponse } from '@sapilume/core/control-center/sources-contract';
import { useEffect, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { sourcesClient } from '../../api/sources-client';
import type { Locale } from '../../i18n';

type PublicSpans = NonNullable<NonNullable<ExternalSearchAuthorizationResponse>['scope']['publicInputPolicy']>['declaredPublicSpans'];

export function PublicSearchInputPicker({
  locale,
  value,
  onChange,
}: {
  readonly locale: Locale;
  readonly value: PublicSpans;
  readonly onChange: (value: PublicSpans) => void;
}) {
  const [page, setPage] = useState<SourceLibraryResponse | null>(null);
  const [cursor, setCursor] = useState<string | undefined>();
  const [sourceId, setSourceId] = useState('');
  const [detail, setDetail] = useState<SourceDetailResponse | null>(null);
  const [spanCursor, setSpanCursor] = useState<string | undefined>();
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    const controller = new AbortController();
    void sourcesClient.sources({ limit: 20, cursor }, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) {
          setPage(next);
          setError(null);
        }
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
      (next) => {
        if (!controller.signal.aborted) {
          setDetail(next);
          setError(null);
        }
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [sourceId, spanCursor]);
  return (
    <fieldset>
      <legend>{locale === 'zh' ? '明确许可公开的原文片段' : 'Exact passages permitted for public disclosure'}</legend>
      <p>
        {locale === 'zh'
          ? '勾选后，片段中的术语可以发送给已批准的搜索服务。只选确实可公开的原文；混合私有依据仍需逐条确认。'
          : 'Selected passages may supply terms to the approved search service. Choose public text; a mixed private basis still needs exact confirmation.'}
      </p>
      <label>
        {locale === 'zh' ? '查看材料' : 'Inspect a Source'}
        <select
          value={sourceId}
          onChange={(event) => {
            setSourceId(event.target.value);
            setSpanCursor(undefined);
          }}
        >
          <option value="">{locale === 'zh' ? '选择材料' : 'Choose a Source'}</option>
          {page?.rows
            .filter((row) => row.lifecycleState === 'ACTIVE')
            .map((row) => (
              <option key={row.sourceId} value={row.sourceId}>
                {row.displayName ?? row.sourceKind}
              </option>
            ))}
        </select>
      </label>
      <button type="button" disabled={cursor === undefined} onClick={() => setCursor(undefined)}>
        {locale === 'zh' ? '材料首页' : 'First Source page'}
      </button>
      <button type="button" disabled={page?.nextCursor == null} onClick={() => setCursor(page!.nextCursor!)}>
        {locale === 'zh' ? '下一页材料' : 'Next Source page'}
      </button>
      {detail?.lifecycleState === 'ACTIVE'
        ? detail.spans.map((span) => (
            <label key={span.evidenceSpanId}>
              <input
                type="checkbox"
                checked={value.some((ref) => ref.evidenceSpanId === span.evidenceSpanId)}
                disabled={value.length >= 128 && !value.some((ref) => ref.evidenceSpanId === span.evidenceSpanId)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...value, { sourceRevisionId: span.sourceRevisionId, evidenceSpanId: span.evidenceSpanId, quoteSha256: span.quoteSha256 }]
                      : value.filter((ref) => ref.evidenceSpanId !== span.evidenceSpanId),
                  )
                }
              />
              <span>{span.quote}</span>
            </label>
          ))
        : null}
      <button type="button" disabled={spanCursor === undefined} onClick={() => setSpanCursor(undefined)}>
        {locale === 'zh' ? '片段首页' : 'First passage page'}
      </button>
      <button type="button" disabled={detail?.nextSpanCursor == null} onClick={() => setSpanCursor(detail!.nextSpanCursor!)}>
        {locale === 'zh' ? '下一页片段' : 'Next passage page'}
      </button>
      <p>{locale === 'zh' ? `已明确选择 ${value.length} 个片段` : `${value.length} passages explicitly selected`}</p>
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
    </fieldset>
  );
}
