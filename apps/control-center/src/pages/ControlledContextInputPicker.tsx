import type { SourceDetailResponse, SourceLibraryResponse } from '@sapilume/core/control-center/sources-contract';
import { useEffect, useRef, useState } from 'react';
import { sourcesClient } from '../api/sources-client';
import primitives from '../components/primitives.module.css';
import { evolutionText } from '../i18n/evolution';

type Label = (key: Parameters<typeof evolutionText>[0]) => string;
type ControlledScope = { kind: 'CONTROLLED_NEW'; sourceId: string; sourceRevisionId: string; evidenceSpanId: string };

export function ControlledContextInputPicker({ busy, label, onSelect }: { busy: boolean; label: Label; onSelect: (scope: ControlledScope) => void }) {
  const [sources, setSources] = useState<SourceLibraryResponse['rows']>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState('');
  const selectedSource = useRef(sourceId);
  selectedSource.current = sourceId;
  const [detail, setDetail] = useState<SourceDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void sourcesClient.sources({ sourceKind: 'AGENT_CONVERSATION', limit: 50 }, controller.signal).then(
      (page) => {
        if (controller.signal.aborted) return;
        setSources(page.rows);
        setCursor(page.nextCursor);
        setLoading(false);
      },
      () => {
        if (!controller.signal.aborted) {
          setError(true);
          setLoading(false);
        }
      },
    );
    return () => controller.abort();
  }, []);

  useEffect(() => {
    setDetail(null);
    if (sourceId === '') return;
    const controller = new AbortController();
    setLoading(true);
    void sourcesClient.sourceDetail(sourceId, { limit: 100 }, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) {
          setDetail(value);
          setLoading(false);
        }
      },
      () => {
        if (!controller.signal.aborted) {
          setError(true);
          setLoading(false);
        }
      },
    );
    return () => controller.abort();
  }, [sourceId]);

  const moreSources = async () => {
    if (cursor === null || loading) return;
    setLoading(true);
    try {
      const page = await sourcesClient.sources({ sourceKind: 'AGENT_CONVERSATION', limit: 50, cursor });
      setSources((previous) => [...previous, ...page.rows]);
      setCursor(page.nextCursor);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  };

  const moreSpans = async () => {
    if (detail?.nextSpanCursor === null || detail === null || loading) return;
    const selected = sourceId;
    setLoading(true);
    try {
      const page = await sourcesClient.sourceDetail(selected, { spanCursor: detail.nextSpanCursor, limit: 100 });
      if (selected === selectedSource.current) setDetail({ ...page, spans: [...detail.spans, ...page.spans] });
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div>
      <p className={primitives.hint}>{label('controlledInputExplanation')}</p>
      <label>
        <span>{label('controlledSource')}</span>{' '}
        <select
          value={sourceId}
          onChange={(event) => {
            selectedSource.current = event.target.value;
            setSourceId(event.target.value);
            setDetail(null);
            setError(false);
          }}
        >
          <option value="">{label('choosePrompt')}</option>
          {sources
            .filter((source) => source.lifecycleState === 'ACTIVE')
            .map((source) => (
              <option key={source.sourceId} value={source.sourceId}>
                {source.displayName ?? source.sourceId}
              </option>
            ))}
        </select>
      </label>
      {cursor === null ? null : (
        <button type="button" disabled={loading} onClick={() => void moreSources()}>
          {label('more')}
        </button>
      )}
      {!loading && sources.length === 0 && cursor === null ? <p>{label('controlledNoSources')}</p> : null}
      {loading ? <p role="status">{label('loading')}</p> : null}
      {error ? <p role="alert">{label('loadError')}</p> : null}
      {detail === null ? null : (
        <div>
          {detail.spans.every((span) => span.role !== 'USER') && detail.nextSpanCursor === null ? <p>{label('controlledNoUserSpans')}</p> : null}
          {detail.spans
            .filter((span) => span.role === 'USER')
            .map((span) => (
              <div key={span.evidenceSpanId}>
                <p>{span.quote.slice(0, 160)}</p>
                <button
                  type="button"
                  aria-label={`${label('controlledInputAction')}: ${span.quote.slice(0, 80)}`}
                  disabled={busy}
                  onClick={() =>
                    onSelect({
                      kind: 'CONTROLLED_NEW',
                      sourceId: detail.sourceId,
                      sourceRevisionId: span.sourceRevisionId,
                      evidenceSpanId: span.evidenceSpanId,
                    })
                  }
                >
                  {label('controlledInputAction')}
                </button>
              </div>
            ))}
          {detail.nextSpanCursor === null ? null : (
            <button type="button" disabled={loading} onClick={() => void moreSpans()}>
              {label('more')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
