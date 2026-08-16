import { describe, expect, it } from 'vitest';
import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import { deriveSystemHealth, SYSTEM_HEALTH_TONES } from './system-health';
import { providerAgentFixture } from '../test-support/agent-fixture';

function sessionWith(input: {
  failedJobs?: number;
  pendingJobs?: number;
  openIssues?: number;
  agentState?: NonNullable<ControlCenterSession['agents'][number]['provider']>['observed']['state'];
}): Pick<ControlCenterSession, 'agents' | 'diagnostics' | 'needsAttention'> {
  const agentState = input.agentState ?? 'CONNECTED';
  return {
    diagnostics: {
      coreVersion: '0.0.0',
      failedJobs: input.failedJobs ?? 0,
      pendingJobs: input.pendingJobs ?? 0,
      cognition: {
        pendingOperations: 0,
        processingOperations: 0,
        failedOperations: 0,
        openTails: 0,
        conflictOperations: 0,
        technical: {
          processorVersion: 'f1-automatic-coverage-v1',
          coveredSegments: 0,
          holeSegments: 0,
          lexicalPendingReceipts: 0,
          lexicalFailedReceipts: 0,
          lexicalWatermarkSeq: 0,
          semanticRelations: 0,
        },
      },
      recentActivity: [],
    },
    needsAttention: {
      issues: [],
      totalCount: input.openIssues ?? 0,
      nextCursor: null,
    },
    agents: [
      providerAgentFixture({
        id: 'codex',
        displayName: 'Codex',
        registrationId: 'agent-1',
        observed: {
            state: agentState,
            reason: null,
            surfaces: [{
              surfaceId: 'cli',
              displayName: 'CLI',
              version: '0.142.0',
              detected: true,
              error: null,
            }],
            integration: {
              kind: 'codex-plugin',
              displayName: { zh: 'Sapilume 插件', en: 'Sapilume plugin' },
              configurationName: { zh: 'MCP', en: 'MCP' },
              installed: true,
              version: '0.0.0',
              configured: true,
            },
        },
      }),
    ],
  };
}

describe('deriveSystemHealth', () => {
  it('maps every health state to its distinct semantic status tone', () => {
    expect(SYSTEM_HEALTH_TONES).toEqual({
      failed: 'failed',
      'needs-attention': 'attention',
      limited: 'limited',
      'in-progress': 'progress',
      healthy: 'healthy',
    });
  });

  it('uses the single documented priority order', () => {
    expect(
      deriveSystemHealth(
        sessionWith({ failedJobs: 1, openIssues: 1, pendingJobs: 1, agentState: 'INCOMPATIBLE' }),
      ),
    ).toBe('failed');
    expect(
      deriveSystemHealth(
        sessionWith({ openIssues: 1, pendingJobs: 1, agentState: 'INCOMPATIBLE' }),
      ),
    ).toBe('needs-attention');
    expect(deriveSystemHealth(sessionWith({ pendingJobs: 1, agentState: 'INCOMPATIBLE' }))).toBe(
      'limited',
    );
    expect(deriveSystemHealth(sessionWith({ pendingJobs: 1 }))).toBe('in-progress');
    expect(deriveSystemHealth(sessionWith({}))).toBe('healthy');
  });

  it('does not turn a user-disabled agent into a system limitation', () => {
    const session = sessionWith({ agentState: 'DETACHED' });
    session.agents[0]!.provider!.preference = 'disabled';
    expect(deriveSystemHealth(session)).toBe('healthy');
  });
});
