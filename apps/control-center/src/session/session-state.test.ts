import { describe, expect, it } from 'vitest';
import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import {
  replaceAgents,
  replaceDataUses,
  replaceUserControl,
} from './session-state';

function sessionFixture(): ControlCenterSession {
  return {
    sessionId: 'session-1',
    csrfToken: 'csrf-1',
    installationId: 'installation-1',
    userControl: {
      userId: 'user-1',
      locale: 'en',
      onboardingStep: 'done',
    },
    dataUses: [
      { useKind: 'NEW_CONVERSATION_CAPTURE', generation: 1, grants: [] },
      { useKind: 'CONTEXT_DELIVERY', generation: 1, grants: [] },
      { useKind: 'NEW_FILE_IMPORT', generation: 1, grants: [] },
      { useKind: 'MODEL_PROCESSING', generation: 1, grants: [] },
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
    readModels: {
      sources: { schemaVersion: 1, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 4, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
      workshop: { schemaVersion: 1, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 4, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
      hive: { schemaVersion: 1, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 4, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
      garden: { schemaVersion: 1, ownerWatermark: 0, latestWrittenOwnerWatermark: 0, displayCacheGeneration: 0, permissionGeneration: 4, deletionGeneration: 0, readiness: 'CURRENT', backlogCount: 0, lastErrorCode: null },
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
    expect(next.dataUses).toBe(current.dataUses);
    expect(next.agents).toBe(current.agents);
    expect(next.diagnostics).toBe(current.diagnostics);
  });

  it('replaces only the server-returned DataUse overviews', () => {
    const current = sessionFixture();
    const nextDataUses = current.dataUses.map((entry) =>
      entry.useKind === 'CONTEXT_DELIVERY'
        ? { ...entry, generation: entry.generation + 1 }
        : entry);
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
    expect(next.dataUses).toBe(current.dataUses);
    expect(next.needsAttention).toBe(result.needsAttention);
    expect(next.diagnostics).toBe(result.diagnostics);
  });
});
