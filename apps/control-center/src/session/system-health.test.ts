import { describe, expect, it } from 'vitest';
import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import { deriveSystemHealth, SYSTEM_HEALTH_TONES } from './system-health';

function sessionWith(input: {
  failedJobs?: number;
  pendingJobs?: number;
  openIssues?: number;
  agentState?: ControlCenterSession['agents'][number]['observed']['state'];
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
    needsAttention: Array.from({ length: input.openIssues ?? 0 }, (_, index) => ({
      issueId: `issue-${index}`,
      code: 'BACKGROUND_WORK_FAILED',
      objectKey: `object-${index}`,
      detail: 'failed',
      updatedAtMs: index,
    })),
    agents: [
      {
        agentRegistrationId: 'agent-1',
        agentType: 'codex',
        displayName: 'Codex',
        preference: 'enabled',
        defaultProjectId: null,
        projectMappings: [],
        observed: {
          state: agentState,
          reasonCode: agentState === 'INCOMPATIBLE' ? 'CODEX_VERSION_UNSUPPORTED' : null,
          cliVersion: '0.142.0',
          desktopVersion: null,
          ideExtensionDetected: false,
          pluginInstalled: true,
          pluginVersion: '0.0.0',
          mcpServerConfigured: true,
        },
      },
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
    session.agents[0]!.preference = 'disabled';
    expect(deriveSystemHealth(session)).toBe('healthy');
  });
});
