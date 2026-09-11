import { describe, expect, it } from 'vitest';
import { sessionFixture } from '../test-support/session-fixture';
import { replaceAgents, replaceDataUses, replaceUserControl, sessionIdentity } from './session-state';

describe('session slice replacement', () => {
  it('binds transient identity to installation, user and session without tying it to refresh or CSRF', () => {
    const current = sessionFixture();
    expect(sessionIdentity({ ...current, csrfToken: 'rotated', diagnostics: { ...current.diagnostics } })).toBe(sessionIdentity(current));
    for (const changed of [
      { ...current, installationId: 'another-installation' },
      { ...current, userControl: { ...current.userControl, userId: 'another-user' } },
      { ...current, sessionId: 'another-session' },
    ])
      expect(sessionIdentity(changed)).not.toBe(sessionIdentity(current));
    expect(sessionIdentity(null)).not.toBe(sessionIdentity(current));
    expect(sessionIdentity({ ...current, installationId: 'a:b', userControl: { ...current.userControl, userId: 'c' } })).not.toBe(
      sessionIdentity({ ...current, installationId: 'a', userControl: { ...current.userControl, userId: 'b:c' } }),
    );
  });

  it('replaces only UserControl for a UserControl command', () => {
    const current = sessionFixture();
    const next = replaceUserControl(current, {
      ...current.userControl,
      locale: 'zh',
    });

    expect(next.userControl.locale).toBe('zh');
    expect(next.dataUses).toBe(current.dataUses);
    expect(next.agents).toBe(current.agents);
    expect(next.diagnostics).toBe(current.diagnostics);
  });

  it('replaces only the server-returned DataUse overviews', () => {
    const current = sessionFixture();
    const nextDataUses = current.dataUses.map((entry) => (entry.useKind === 'CONTEXT_DELIVERY' ? { ...entry, generation: entry.generation + 1 } : entry));
    const next = replaceDataUses(current, nextDataUses);

    expect(next.dataUses).toEqual(nextDataUses);
    expect(next.dataUses).not.toBe(nextDataUses);
    expect(next.readModels).toBe(current.readModels);
    expect(next.userControl).toBe(current.userControl);
    expect(next.agents).toBe(current.agents);
  });

  it('atomically replaces every slice affected by an agent command', () => {
    const current = sessionFixture();
    const result = {
      agents: current.agents.slice(),
      needsAttention: {
        issues: [
          {
            issueId: 'issue-1',
            code: 'AGENT_REPROBE_FAILED',
            objectKey: 'codex',
            detail: 'probe failed',
            activeFromMs: 1,
            updatedAtMs: 1,
          },
        ],
        totalCount: 1,
        nextCursor: null,
      },
      diagnostics: {
        ...current.diagnostics,
        recentActivity: [
          {
            entryId: 'activity-1',
            kind: 'AGENT_REPROBED',
            summary: 'catalog re-synced',
            createdAtMs: 1,
          },
        ],
      },
    };
    const next = replaceAgents(current, result);

    expect(next.agents).toBe(result.agents);
    expect(next.userControl).toBe(current.userControl);
    expect(next.dataUses).toBe(current.dataUses);
    expect(next.needsAttention).toBe(result.needsAttention);
    expect(next.diagnostics).toBe(result.diagnostics);
  });
});
