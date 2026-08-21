import { describe, expect, it } from 'vitest';
import { dataUseScopeAllAny, exactDataUseScope, type DataUseKind, type DataUseScope } from '@sapilume/core/data-lifecycle-contract';
import type { DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import { catalogAgentFixture, providerAgentFixture } from '../../test-support/agent-fixture';
import { agentEvidenceSummaries, agentGapCount, agentPermissionSummary } from './agent-presentation';

function overview(useKind: DataUseKind, scopes: readonly DataUseScope[]): DataUseOverview {
  return {
    useKind,
    generation: 1,
    grants: scopes.map((scope, index) => ({
      permissionId: `permission-${useKind}-${index}`,
      useKind,
      scope,
      state: 'granted',
      generation: 1,
      retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
      createdAtMs: 1,
      updatedAtMs: 1,
    })),
  };
}

describe('Agent directory presentation from canonical owners', () => {
  it('uses DataLifecycle coverage semantics instead of treating every grant as Agent permission', () => {
    const registrationId = 'registration-codex';
    expect(
      agentPermissionSummary(
        [
          overview('NEW_CONVERSATION_CAPTURE', [dataUseScopeAllAny()]),
          overview('CONVERSATION_HISTORY_READ', []),
          overview('CONTEXT_DELIVERY', [dataUseScopeAllAny()]),
        ],
        registrationId,
      ),
    ).toEqual({ capture: true, historyRead: false, contextDelivery: false });

    expect(
      agentPermissionSummary(
        [
          overview('NEW_CONVERSATION_CAPTURE', []),
          overview('CONVERSATION_HISTORY_READ', [exactDataUseScope({ agent: registrationId })]),
          overview('CONTEXT_DELIVERY', [exactDataUseScope({ agent: registrationId })]),
        ],
        registrationId,
      ),
    ).toEqual({ capture: false, historyRead: true, contextDelivery: true });
  });

  it('uses the complete backend gap projection instead of the paginated issue list', () => {
    const agent = providerAgentFixture({
      id: 'codex',
      displayName: 'Codex',
      openGapCount: 2,
    });
    expect(agentGapCount(agent)).toBe(2);
  });

  it('renders only typed catalog evidence without substituting provider claims', () => {
    const agent = providerAgentFixture({ id: 'codex', displayName: 'Codex' });
    const [summary] = agentEvidenceSummaries(agent, 'en');
    expect(summary).toMatchObject({
      surface: 'TUI · tui',
      version: '1.0.0',
      grade: 'Implementation or verification pending',
      platforms: 'MACOS ARM64',
      limitations: ['Full adapter pending'],
      contractVersion: null,
    });
    expect([summary?.surface, summary?.version, summary?.grade, summary?.platforms, ...(summary?.limitations ?? [])].join(' ')).not.toContain(
      'IMPLEMENTED_VERIFICATION_PENDING',
    );
  });

  it('renders the Cline runtime-package limit instead of an invented platform claim', () => {
    const agent = catalogAgentFixture({
      id: 'cline',
      displayName: 'Cline',
      evidence: [
        {
          productVersionRange: { minimumInclusive: '3.0.54', maximumInclusive: '3.0.54' },
          platform: { os: 'MACOS', arch: 'ARM64', environment: 'NATIVE' },
          contractVersion: null,
          evidenceGrade: 'NATIVE_TUI_CONTEXT_AND_BEHAVIOR_VERIFIED',
          limitations: ['FULL_ADAPTER_PENDING', 'NATIVE_RUNTIME_PACKAGE_UNAVAILABLE'],
        },
      ],
    });

    expect(agentEvidenceSummaries(agent, 'en')[0]?.limitations).toEqual(['Full adapter pending', 'Native runtime package is currently unavailable']);
  });
});
