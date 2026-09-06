// @vitest-environment happy-dom

import type { DataUseGrantView, DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import { exactDataUseScope } from '@sapilume/core/data-lifecycle-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataLifecycleClient } from '../../api/data-lifecycle-client';
import { DataUseGrantHistory } from './DataUsePanel';

const dataUses: DataUseOverview[] = [{ useKind: 'NEW_CONVERSATION_CAPTURE', generation: 1, grants: [] }];

function historyGrant(index: number): DataUseGrantView {
  return {
    permissionId: `revoked-${String(index).padStart(2, '0')}`,
    useKind: 'NEW_CONVERSATION_CAPTURE',
    scope: exactDataUseScope({ operation: `history-${String(index).padStart(2, '0')}` }),
    state: 'revoked',
    generation: index + 1,
    retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
    createdAtMs: index,
    updatedAtMs: index + 1,
  };
}

describe('DataUseGrantHistory', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await act(async () => root.unmount());
    container.remove();
  });

  it('replaces one bounded history page instead of accumulating revoked rows in the DOM', async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => historyGrant(index));
    const secondPage = Array.from({ length: 20 }, (_, index) => historyGrant(index + 20));
    vi.spyOn(dataLifecycleClient, 'dataUseGrantHistory').mockImplementation(async (cursor) =>
      cursor === undefined ? { grants: firstPage, nextCursor: 'page-2' } : { grants: secondPage, nextCursor: null },
    );
    await act(async () => root.render(<DataUseGrantHistory dataUses={dataUses} locale="en" agents={[]} bindingRootPaths={new Map()} />));

    const show = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Show revocation history')!;
    await act(async () => show.click());
    expect(container.querySelectorAll('li')).toHaveLength(20);
    expect(container.textContent).toContain('history-00');

    const next = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Next page')!;
    await act(async () => next.click());
    expect(container.querySelectorAll('li')).toHaveLength(20);
    expect(container.textContent).not.toContain('history-00');
    expect(container.textContent).toContain('history-20');
  });
});
