import { useCallback, useEffect, useRef, useState } from 'react';
import type { CognitionMocNodeDetailResponse, CognitionMocNodesResponse } from '@sapilume/core/control-center/hive-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { hiveClient } from '../../api/hive-client';
import { commandErrorText } from '../../api/command-error';
import { VirtualWindow } from '../../components/VirtualWindow';
import { translate as t } from '../../i18n';
import { COGNITION_FRESHNESS_LABELS } from '../../i18n/cognition-quality';
import { useInspector } from '../../inspector/InspectorProvider';
import space from '../cognition-space/cognition-space.module.css';

type MocNode = CognitionMocNodesResponse['nodes'][number];

export function CognitionMocPanel({ locale, revision }: { locale: Locale; revision: string }) {
  const { openInspector } = useInspector();
  const [nodesSnapshot, setNodes] = useState<{ revision: string; value: CognitionMocNodesResponse } | null>(null);
  const [nodeCursor, setNodeCursor] = useState<string | null>(null);
  const [storedNodeHistory, setNodeHistory] = useState<readonly (string | null)[]>([]);
  const [detailSnapshot, setDetail] = useState<{ revision: string; value: CognitionMocNodeDetailResponse } | null>(null);
  const [membershipCursor, setMembershipCursor] = useState<string | null>(null);
  const [relationCursor, setRelationCursor] = useState<string | null>(null);
  const [errorSnapshot, setError] = useState<{ revision: string; value: unknown } | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const nodes = nodesSnapshot?.revision === revision ? nodesSnapshot.value : null;
  const nodeHistory = nodesSnapshot?.revision === revision ? storedNodeHistory : [];
  const detail = detailSnapshot?.revision === revision ? detailSnapshot.value : null;
  const error = errorSnapshot?.revision === revision ? errorSnapshot.value : null;

  const loadNodes = useCallback(
    async (cursor: string | null, history: readonly (string | null)[]) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setBusy(true);
      setError(null);
      setDetail(null);
      setMembershipCursor(null);
      setRelationCursor(null);
      try {
        const response = await hiveClient.cognitionMoc({ ...(cursor === null ? {} : { cursor }), limit: 100 }, controller.signal);
        if (controller.signal.aborted) return;
        setNodes({ revision, value: response });
        setNodeCursor(cursor);
        setNodeHistory(history);
      } catch (failure) {
        if (!controller.signal.aborted) setError({ revision, value: failure });
      } finally {
        if (request.current === controller) setBusy(false);
      }
    },
    [revision],
  );

  const loadDetail = async (node: MocNode, nextMembershipCursor: string | null, nextRelationCursor: string | null) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      const response = await hiveClient.cognitionMocNode(
        node.nodeKind,
        node.nodeId,
        {
          ...(nextMembershipCursor === null ? {} : { membershipCursor: nextMembershipCursor }),
          ...(nextRelationCursor === null ? {} : { collectionRelationCursor: nextRelationCursor }),
          limit: 100,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setDetail({ revision, value: response });
      setMembershipCursor(nextMembershipCursor);
      setRelationCursor(nextRelationCursor);
    } catch (failure) {
      if (!controller.signal.aborted) setError({ revision, value: failure });
    } finally {
      if (request.current === controller) setBusy(false);
    }
  };

  useEffect(() => {
    void revision;
    void loadNodes(null, []);
    return () => request.current?.abort();
  }, [loadNodes, revision]);

  const selectedNode = detail?.node ?? null;
  return (
    <section aria-label={t('mocTitle', locale)} aria-busy={busy}>
      <h2>{t('mocTitle', locale)}</h2>
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
      {(nodes?.nodes.length ?? 0) === 0 ? (
        <p className={space.muted}>{t('mocEmpty', locale)}</p>
      ) : (
        <VirtualWindow
          items={nodes?.nodes ?? []}
          rowHeight={64}
          viewportHeight={320}
          itemKey={(node) => `${node.nodeKind}:${node.nodeId}`}
          ariaLabel={t('mocNodesLabel', locale)}
          renderRow={(node, _index, focus) => (
            <button
              type="button"
              className={`${space.listButton} ${selectedNode?.nodeId === node.nodeId && selectedNode.nodeKind === node.nodeKind ? space.selected : ''}`}
              {...focus}
              onClick={() => void loadDetail(node, null, null)}
            >
              {node.displayName} · {t(node.nodeKind === 'TOPIC' ? 'mocTopic' : 'mocCollection', locale)} ·{' '}
              {t('mocCognitionCount', locale).replace('{count}', String(node.directCognitionCount))}
            </button>
          )}
        />
      )}
      <div>
        {nodeHistory.length === 0 ? null : (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              const previous = nodeHistory.at(-1) ?? null;
              void loadNodes(previous, nodeHistory.slice(0, -1));
            }}
          >
            {t('mocPreviousPage', locale)}
          </button>
        )}
        {nodes?.nextCursor === null || nodes?.nextCursor === undefined ? null : (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void loadNodes(nodes.nextCursor, [...nodeHistory, nodeCursor]);
            }}
          >
            {t('mocNextPage', locale)}
          </button>
        )}
      </div>
      {detail === null ? null : (
        <section aria-label={t('mocNodeDetailsLabel', locale)}>
          <h3>{detail.node.displayName}</h3>
          <h4>{t('mocMemberships', locale)}</h4>
          {detail.memberships.rows.length === 0 ? (
            <p className={space.muted}>{t('mocNoMemberships', locale)}</p>
          ) : (
            <VirtualWindow
              items={detail.memberships.rows}
              rowHeight={56}
              viewportHeight={280}
              itemKey={(membership) => membership.cognitionId}
              ariaLabel={t('mocMemberships', locale)}
              renderRow={(membership, _index, focus) => (
                <button
                  type="button"
                  className={space.listButton}
                  {...focus}
                  onClick={(event) => openInspector({ kind: 'cognition', id: membership.cognitionId }, event.currentTarget)}
                >
                  {membership.title} · {membership.cognitionType} · {COGNITION_FRESHNESS_LABELS[membership.freshnessStatus][locale]}
                </button>
              )}
            />
          )}
          {detail.memberships.nextCursor === null ? null : (
            <button type="button" disabled={busy} onClick={() => void loadDetail(detail.node, detail.memberships.nextCursor, relationCursor)}>
              {t('mocLoadMoreCognitions', locale)}
            </button>
          )}
          {membershipCursor === null ? null : (
            <button type="button" disabled={busy} onClick={() => void loadDetail(detail.node, null, relationCursor)}>
              {t('mocFirstPage', locale)}
            </button>
          )}
          {detail.node.nodeKind === 'TOPIC' ? null : (
            <>
              <h4>{t('mocCollectionRelations', locale)}</h4>
              {detail.collectionRelations.rows.length === 0 ? (
                <p className={space.muted}>{t('mocNoCollectionRelations', locale)}</p>
              ) : (
                <VirtualWindow
                  items={detail.collectionRelations.rows}
                  rowHeight={48}
                  viewportHeight={240}
                  itemKey={(relation) => `${relation.direction}:${relation.collectionId}`}
                  ariaLabel={t('mocCollectionRelations', locale)}
                  renderRow={(relation, _index, focus) => (
                    <span {...focus}>
                      {t(relation.direction === 'PARENT' ? 'mocParentCollection' : 'mocChildCollection', locale)} · {relation.displayName}
                    </span>
                  )}
                />
              )}
              {detail.collectionRelations.nextCursor === null ? null : (
                <button type="button" disabled={busy} onClick={() => void loadDetail(detail.node, membershipCursor, detail.collectionRelations.nextCursor)}>
                  {t('mocLoadMoreRelations', locale)}
                </button>
              )}
              {relationCursor === null ? null : (
                <button type="button" disabled={busy} onClick={() => void loadDetail(detail.node, membershipCursor, null)}>
                  {t('mocFirstPage', locale)}
                </button>
              )}
            </>
          )}
        </section>
      )}
    </section>
  );
}
