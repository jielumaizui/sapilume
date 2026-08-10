import { describe, expect, it } from 'vitest';
import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import {
  replaceAgents,
  replaceProjectCommand,
  replaceUserControl,
} from './session-state';

function sessionFixture(): ControlCenterSession {
  return {
    sessionId: 'session-1',
    csrfToken: 'csrf-1',
    userControl: {
      userId: 'user-1',
      locale: 'en',
      onboardingStep: 'done',
      defaultProjectId: 'project-1',
    },
    projects: [{ projectId: 'project-1', name: 'Alpha' }],
    dataUses: [
      { useKind: 'NEW_CONVERSATION_CAPTURE', generation: 1, grants: [] },
      { useKind: 'CONTEXT_DELIVERY', generation: 1, grants: [] },
      { useKind: 'MANUAL_FILE_IMPORT', generation: 1, grants: [] },
      { useKind: 'COGNITION_MODEL_PROCESSING', generation: 1, grants: [] },
    ],
    agents: [],
    needsAttention: [],
    diagnostics: {
      coreVersion: '0.0.0',
      pendingJobs: 0,
      failedJobs: 0,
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
    controlCenterAddress: 'http://sapilume-test.localhost:23117/',
  };
}

describe('session slice replacement', () => {
  it('replaces only UserControl for a UserControl command', () => {
    const current = sessionFixture();
    const next = replaceUserControl(current, {
      ...current.userControl,
      locale: 'zh',
    });

    expect(next.userControl.locale).toBe('zh');
    expect(next.projects).toBe(current.projects);
    expect(next.agents).toBe(current.agents);
    expect(next.diagnostics).toBe(current.diagnostics);
  });

  it('replaces UserControl and Projects atomically for a project command', () => {
    const current = sessionFixture();
    const next = replaceProjectCommand(current, {
      userControl: { ...current.userControl, defaultProjectId: 'project-2' },
      projects: [
        ...current.projects,
        { projectId: 'project-2', name: 'Beta' },
      ],
    });

    expect(next.userControl.defaultProjectId).toBe('project-2');
    expect(next.projects.map((project) => project.name)).toEqual(['Alpha', 'Beta']);
    expect(next.dataUses).toBe(current.dataUses);
    expect(next.agents).toBe(current.agents);
  });

  it('atomically replaces every slice affected by an agent command', () => {
    const current = sessionFixture();
    const result = {
      agents: current.agents.slice(),
      needsAttention: [{
        issueId: 'issue-1',
        code: 'AGENT_REPROBE_FAILED',
        objectKey: 'codex',
        detail: 'probe failed',
        updatedAtMs: 1,
      }],
      diagnostics: {
        ...current.diagnostics,
        recentActivity: [{
          entryId: 'activity-1',
          kind: 'AGENT_REPROBED',
          summary: 'catalog re-synced',
          createdAtMs: 1,
        }],
      },
    };
    const next = replaceAgents(current, result);

    expect(next.agents).toBe(result.agents);
    expect(next.userControl).toBe(current.userControl);
    expect(next.projects).toBe(current.projects);
    expect(next.needsAttention).toBe(result.needsAttention);
    expect(next.diagnostics).toBe(result.diagnostics);
  });
});
