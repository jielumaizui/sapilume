import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { CognitionCommandView } from '../modules/cognition/cognition-contract.js';
import { WindowsCognitionForegroundPublisher } from '../composition/cognition-foreground-publisher-composition.js';
import { ApplicationCommandRouter } from './application-command-router.js';
import { SerialCognitionForegroundPublisher } from './cognition-foreground-publisher.js';

const commandInput = (callerIdempotencyKey: string) => ({
  kind: 'DISTILL' as const,
  commandText: 'remember this',
  callerIdempotencyKey,
  targetHint: null,
});

describe('application command admission', () => {
  it.each([
    {
      label: 'baseline serial publication',
      windows: false,
      expected: ['submit-1', 'drive-operation-1', 'deliver-command-1', 'event-loop-boundary', 'submit-2', 'drive-operation-2', 'deliver-command-2'],
    },
    {
      label: 'Windows bounded group publication',
      windows: true,
      expected: [
        'transaction-start',
        'submit-1',
        'submit-2',
        'transaction-end',
        'drive-operation-1',
        'drive-operation-2',
        'event-loop-boundary',
        'transaction-start',
        'deliver-command-1',
        'deliver-command-2',
        'transaction-end',
      ],
    },
  ])('keeps $label explicit and drives each command once', async ({ windows, expected }) => {
    const events: string[] = [];
    const views = new Map<string, CognitionCommandView>();
    let ordinal = 0;
    const submit = () => {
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
        state: 'blocked_model_setup',
        finalResult: 'MODEL_SETUP_REQUIRED',
        finalCognitionId: null,
        finalDetailCode: null,
        notificationDelivered: false,
        createdAtMs: 1,
        finalizedAtMs: null,
      });
      return { commandId, operationId, replayed: false };
    };
    const cognition = {
      submit,
      claimSpecific: () => null,
      driveInteractive: async (operationId: string) => {
        events.push(`drive-${operationId}`);
        return views.get(operationId) ?? null;
      },
      commandView: () => {
        throw new Error('router repeated the interactive driver terminal read');
      },
      markNotificationDelivered: (commandId: string) => events.push(`deliver-${commandId}`),
      commandAgentRegistrationId: () => null,
    } as unknown as Cognition;
    let foregroundHolders = 0;
    const router = new ApplicationCommandRouter({
      cognition,
      foregroundPublisher: windows
        ? new WindowsCognitionForegroundPublisher(cognition, {
            transaction: <T>(operation: () => T): T => {
              events.push('transaction-start');
              const result = operation();
              events.push('transaction-end');
              return result;
            },
          })
        : new SerialCognitionForegroundPublisher(cognition),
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

    await Promise.all([router.submitBrowserCommand(commandInput('request-1')), router.submitBrowserCommand(commandInput('request-2'))]);
    await waitForImmediate();

    expect(events).toEqual(expected);
    expect(foregroundHolders).toBe(0);
  });
});
