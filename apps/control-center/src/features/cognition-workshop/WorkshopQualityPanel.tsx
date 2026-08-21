import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkshopQualityFindingResponse } from '@sapilume/core/control-center/workshop-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { workshopClient } from '../../api/workshop-client';
import { commandErrorText } from '../../api/command-error';
import { pathForRoute } from '../../app/route-paths';
import { VirtualWindow } from '../../components/VirtualWindow';
import { translate as t } from '../../i18n';
import { QUALITY_FINDING_LABELS, QUALITY_OBJECT_LABELS } from '../../i18n/cognition-quality';
import { useInspector } from '../../inspector/InspectorProvider';
import space from '../cognition-space/cognition-space.module.css';

export function WorkshopQualityPanel({ locale, revision }: { locale: Locale; revision: string }) {
  const { openInspector } = useInspector();
  const [page, setPage] = useState<WorkshopQualityFindingResponse | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [history, setHistory] = useState<readonly (string | null)[]>([]);
  const [error, setError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async (nextCursor: string | null, nextHistory: readonly (string | null)[]) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      const response = await workshopClient.cognitionQualityFindings(
        {
          ...(nextCursor === null ? {} : { cursor: nextCursor }),
          limit: 50,
          statuses: 'OPEN,RESOLVED',
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setPage(response);
      setCursor(nextCursor);
      setHistory(nextHistory);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure);
    } finally {
      if (request.current === controller) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void revision;
    void load(null, []);
    return () => request.current?.abort();
  }, [load, revision]);

  if ((page?.rows.length ?? 0) === 0 && error === null) return null;
  return (
    <section aria-label={t('qualityFindingsTitle', locale)} aria-busy={busy}>
      <h2>{t('qualityFindingsTitle', locale)}</h2>
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      <VirtualWindow
        items={page?.rows ?? []}
        rowHeight={64}
        viewportHeight={320}
        itemKey={(finding) => `${finding.findingKey}:${finding.findingVersion}`}
        ariaLabel={t('qualityFindingsLabel', locale)}
        renderRow={(finding, _index, focus) => {
          const label = [
            QUALITY_FINDING_LABELS[finding.findingKind][locale],
            QUALITY_OBJECT_LABELS[finding.objectKind][locale],
            t(finding.status === 'OPEN' ? 'qualityStatusOpen' : 'qualityStatusResolved', locale),
            `v${finding.findingVersion}`,
          ].join(' · ');
          const cognitionId = finding.cognitionIds[0];
          return cognitionId === undefined ? (
            <span {...focus}>{label}</span>
          ) : (
            <button
              type="button"
              className={space.listButton}
              {...focus}
              onClick={(event) => openInspector({ kind: 'cognition', id: cognitionId }, event.currentTarget, pathForRoute('hive'))}
            >
              {label}
            </button>
          );
        }}
      />
      {history.length === 0 ? null : (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            const previous = history.at(-1) ?? null;
            void load(previous, history.slice(0, -1));
          }}
        >
          {t('qualityPreviousPage', locale)}
        </button>
      )}
      {page?.nextCursor === null || page?.nextCursor === undefined ? null : (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void load(page.nextCursor, [...history, cursor]);
          }}
        >
          {t('qualityNextPage', locale)}
        </button>
      )}
    </section>
  );
}
