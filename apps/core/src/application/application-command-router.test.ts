import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { CognitionCommandView } from '../modules/cognition/cognition-contract.js';
import { ApplicationCommandRouter } from './application-command-router.js';

const commandInput = (callerIdempotencyKey: string) => ({
  kind: 'DISTILL' as const,
  commandText: 'remember this',
  callerIdempotencyKey,
  targetHint: null,
});

describe('application command admission', () => {
  it('yields between owner admission transactions without serializing interactive execution', async () => {
    const events: string[] = [];
    const views = new Map<string, CognitionCommandView>();
    let ordinal = 0;
    const cognition = {
      submit: () => {
        ordinal += 1;
        const operationId = `operation-${ordinal}`;
        const commandId = `command-${ordinal}`;
        events.push(`submit-${ordinal}`);
        if (ordinal === 1) void waitForImmediate().then(() => events.push('event-loop-boundary'));
        views.set(operationId, {
          commandId,
          operationId,
          channel: 'BROWSER',
          kind: 'DISTILL',
          state: 'received',
          finalResult: null,
          finalCognitionId: null,
          finalDetailCode: null,
          notificationDelivered: false,
          createdAtMs: 1,
          finalizedAtMs: null,
        });
        return { commandId, operationId, replayed: false };
      },
      driveInteractive: async (operationId: string) => {
        events.push(`drive-${operationId}`);
        return views.get(operationId) ?? null;
      },
      commandView: () => {
        throw new Error('router repeated the interactive driver terminal read');
      },
      markNotificationDelivered: () => undefined,
      commandAgentRegistrationId: () => null,
    } as unknown as Cognition;
    let foregroundHolders = 0;
    const router = new ApplicationCommandRouter({
      cognition,
      foregroundWork: {
        withForegroundPriority: async (operation) => {
          foregroundHolders += 1;
          try {
            return await operation();
          } finally {
            foregroundHolders -= 1;
          }
        },
      },
      interactiveBudgetMs: 1_000,
    });

    await Promise.all([
      router.submitBrowserCommand(commandInput('request-1')),
      router.submitBrowserCommand(commandInput('request-2')),
    ]);

    expect(events).toEqual([
      'submit-1',
      'drive-operation-1',
      'event-loop-boundary',
      'submit-2',
      'drive-operation-2',
    ]);
    expect(foregroundHolders).toBe(0);
  });
});
