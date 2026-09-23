// @vitest-environment happy-dom

import { act, useLayoutEffect } from 'react';
import { createHash } from 'node:crypto';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceDetailResponse } from '@sapilume/core/control-center/sources-contract';
import { sessionFixture } from '../../test-support/session-fixture';
import { InspectorOutlet } from './InspectorOutlet';

const mocks = vi.hoisted(() => ({ sourceDetail: vi.fn(), sourceDeleteStatus: vi.fn(), sourceFolders: vi.fn() }));
let currentSession = sessionFixture();
const descriptor = { kind: 'source' as const, id: 'source-1' };
vi.mock('../../session/SessionProvider', () => ({
  useSession: () => ({ session: currentSession, refresh: async () => undefined, replaceUserControl: () => undefined }),
}));
vi.mock('../../inspector/InspectorProvider', () => ({ useInspector: () => ({ descriptor, closeInspector: () => undefined, openInspector: () => undefined }) }));
vi.mock('../../preferences/UiPreferencesProvider', () => ({ useUiPreferences: () => ({ resolvedTheme: 'dawn', setThemePreference: () => undefined }) }));
vi.mock('../../api/sources-client', () => ({ sourcesClient: mocks }));

describe('InspectorOutlet Source revision lifetime', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    currentSession = sessionFixture();
    mocks.sourceDetail.mockReset();
    mocks.sourceDeleteStatus.mockReset().mockResolvedValue(null);
    mocks.sourceFolders.mockReset().mockResolvedValue({ folders: [] });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
    }
  });

  it('removes actual Source quotes at commit on a Source revision change without remounting for a Hive update', async () => {
    const quote = 'Private quote from old Source';
    const detail: SourceDetailResponse = {
      sourceId: 'source-1',
      sourceKind: 'USER_COMMAND',
      sourceGeneration: 1,
      lifecycleState: 'ACTIVE',
      organization: null,
      latestRevision: null,
      representation: null,
      web: null,
      conversation: null,
      spans: [
        {
          evidenceSpanId: 'span-1',
          sourceRevisionId: 'revision-1',
          startUtf8Byte: 0,
          endUtf8Byte: Buffer.byteLength(quote),
          quoteSha256: createHash('sha256').update(quote).digest('hex'),
          lineStart: null,
          lineEnd: null,
          role: 'COMMAND',
          quote,
        },
      ],
      evidenceSpanCount: 1,
      nextSpanCursor: null,
      focusedSpanId: null,
    };
    let resolve!: (value: SourceDetailResponse) => void;
    mocks.sourceDetail.mockResolvedValueOnce(detail).mockReturnValueOnce(
      new Promise<SourceDetailResponse>((done) => {
        resolve = done;
      }),
    );
    const commits: string[] = [];
    function ObserveCommit({ changed }: { changed: boolean }) {
      useLayoutEffect(() => {
        if (changed) commits.push(container.textContent ?? '');
      }, [changed]);
      return null;
    }
    const render = (changed: boolean) =>
      root.render(
        <>
          <InspectorOutlet />
          <ObserveCommit changed={changed} />
        </>,
      );
    try {
      await act(async () => {
        render(false);
        await import('./InspectorPanel');
        await import('../../features/sources/SourceInspectorContent');
      });
      expect(container.textContent).toContain(detail.spans[0]!.quote);
      currentSession = {
        ...currentSession,
        readModels: {
          ...currentSession.readModels,
          hive: {
            ...currentSession.readModels.hive,
            ownerWatermark: 5,
          },
        },
      };
      await act(async () => {
        render(false);
      });
      expect(mocks.sourceDetail).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain(detail.spans[0]!.quote);
      currentSession = {
        ...currentSession,
        readModels: {
          ...currentSession.readModels,
          sources: {
            ...currentSession.readModels.sources,
            deletionGeneration: 1,
          },
        },
      };
      await act(async () => {
        render(true);
      });
      expect(commits).toHaveLength(1);
      expect(commits[0]).not.toContain(detail.spans[0]!.quote);
      expect(mocks.sourceDetail).toHaveBeenCalledTimes(2);
      expect(mocks.sourceDetail.mock.calls[0]![2].aborted).toBe(true);
      await act(async () => {
        resolve({ ...detail, spans: [], evidenceSpanCount: 0, lifecycleState: 'CONTENT_REMOVED' });
      });
      expect(container.textContent).not.toContain(detail.spans[0]!.quote);
    } finally {
      await act(async () => {
        resolve({ ...detail, spans: [], evidenceSpanCount: 0, lifecycleState: 'CONTENT_REMOVED' });
      });
    }
  });
});
