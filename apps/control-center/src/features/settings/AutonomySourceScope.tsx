import type { AutonomyEnvelope } from '@sapilume/core/control-center/autonomy-contract';
import type { SourceLibraryResponse } from '@sapilume/core/control-center/sources-contract';
import { useEffect, useState } from 'react';
import { sourcesClient } from '../../api/sources-client';
import { commandErrorText } from '../../api/command-error';
import type { Locale } from '../../i18n';

export function AutonomySourceScope({
  locale,
  value,
  onChange,
  disabled,
}: {
  readonly locale: Locale;
  readonly value: AutonomyEnvelope['sourceScope'];
  readonly onChange: (value: AutonomyEnvelope['sourceScope']) => void;
  readonly disabled: boolean;
}) {
  const [page, setPage] = useState<SourceLibraryResponse | null>(null);
  const [cursor, setCursor] = useState<string | undefined>();
  const [error, setError] = useState<unknown>(null);
  const selected = value.kind === 'SOURCE_SET' ? value.sourceIds : [];
  const all = value.kind === 'ALL_CURRENT_AND_FUTURE';
  useEffect(() => {
    if (all) return;
    const controller = new AbortController();
    setPage(null);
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
  }, [all, cursor]);
  return (
    <fieldset disabled={disabled}>
      <legend>{locale === 'zh' ? '可处理的材料' : 'Materials to process'}</legend>
      <label>
        <input
          type="checkbox"
          checked={all}
          onChange={(event) => {
            if (event.target.checked) onChange({ kind: 'ALL_CURRENT_AND_FUTURE' });
            else onChange({ kind: 'SOURCE_SET', sourceIds: selected });
          }}
        />
        {locale === 'zh' ? '全部已导入材料与之后获准的来源' : 'All imported materials and future permitted Sources'}
      </label>
      {all ? null : (
        <>
          {page?.rows
            .filter((row) => row.lifecycleState === 'ACTIVE')
            .map((row) => (
              <label key={row.sourceId}>
                <input
                  type="checkbox"
                  checked={selected.includes(row.sourceId)}
                  disabled={!selected.includes(row.sourceId) && selected.length >= 128}
                  onChange={(event) => {
                    const next = event.target.checked ? [...selected, row.sourceId] : selected.filter((id) => id !== row.sourceId);
                    onChange({ kind: 'SOURCE_SET', sourceIds: next });
                  }}
                />
                {row.displayName ?? row.sourceKind}
              </label>
            ))}
          <p>{locale === 'zh' ? `已选 ${selected.length} 个来源` : `${selected.length} Sources selected`}</p>
          <button type="button" disabled={cursor === undefined} onClick={() => setCursor(undefined)}>
            {locale === 'zh' ? '首页' : 'First page'}
          </button>
          <button type="button" disabled={page?.nextCursor == null} onClick={() => setCursor(page!.nextCursor!)}>
            {locale === 'zh' ? '下一页' : 'Next page'}
          </button>
          {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
        </>
      )}
    </fieldset>
  );
}
