import { readPublishedRange } from './published-range.js';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { AgentConnectorCoreClient, contextHandoffReportId, runBoundaryEventId } from '@sapilume/agent-connector-bridge/core-client';
import { readWorkBuddyTranscript } from '@sapilume/agent-connector-bridge/workbuddy-transcript-files';
import { type WorkBuddyHook, WorkBuddyProtocolError } from '@sapilume/agent-connector-bridge/workbuddy-native';
import {
  agentConnectorAcceptanceIsSuccessful,
  agentConnectorCapabilityFingerprint,
  agentConnectorContextForInjection,
} from '@sapilume/contracts/agent-connector-contract';

export const WORKBUDDY_IDENTITY = {
  agentType: 'workbuddy',
  surfaceId: 'desktop',
  capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'workbuddy', surfaceId: 'desktop' }),
} as const;

export interface WorkBuddyHookPort {
  readonly client: Pick<AgentConnectorCoreClient, 'bootstrap' | 'preflight' | 'deliverContext' | 'event' | 'observeRunBoundary' | 'reportContextHandoff'>;
  readonly installationId: string;
  readonly profileRoot: string;
  readonly bindingSecret: (account: string) => Promise<string>;
  readonly writeResponse: (response: unknown) => Promise<void>;
  readonly gap: (code: string) => void;
  readonly readTranscript?: typeof readWorkBuddyTranscript;
}

/** Submit never waits for transcript publication; capture starts at a post-publication hook. */
export async function handleWorkBuddyHook(hook: WorkBuddyHook, port: WorkBuddyHookPort): Promise<void> {
  // SubagentStart precedes transcript publication. SubagentStop owns the settled read.
  if (hook.event === 'SubagentStart') {
    await port.writeResponse({});
    return;
  }
  if (hook.child && (hook.event !== 'SubagentStop' || !hook.agentId)) throw new WorkBuddyProtocolError('WORKBUDDY_CHILD_IDENTITY_INVALID');
  const identity = { ...WORKBUDDY_IDENTITY, connectorInstallationId: port.installationId, nativeSessionId: hook.sessionId, nativeTurnId: hook.turnId };
  const bootstrap = await port.client.bootstrap({
    ...WORKBUDDY_IDENTITY,
    connectorInstallationId: port.installationId,
    nativeSessionId: hook.sessionId,
    lifecycleSource: null,
  });
  if (bootstrap.outcome !== 'CONNECTED') {
    await port.writeResponse({});
    return;
  }
  if (bootstrap.bindingKeychainAccount === null) throw new WorkBuddyProtocolError('WORKBUDDY_BINDING_MISSING');
  const secret = await port.bindingSecret(bootstrap.bindingKeychainAccount);
  const boundary = async (value: 'START' | 'TERMINAL' | 'UNKNOWN') =>
    port.client.observeRunBoundary(
      {
        ...identity,
        eventId: runBoundaryEventId(value, hook.sessionId, hook.turnId),
        boundary: value,
        observedAtMs: Date.now(),
      },
      secret,
    );
  if (hook.event === 'UserPromptSubmit') {
    if (hook.internal) {
      await port.writeResponse({});
      return;
    }
    const decision = await port.client.preflight({ ...identity, eventKind: 'USER_PROMPT_SUBMITTED', cwdHint: hook.cwd }, secret);
    if (!decision.contextEligible && !decision.captureEligible) {
      await port.writeResponse({});
      return;
    }
    await boundary('START');
    if (!decision.contextEligible) {
      await port.writeResponse({});
      return;
    }
    const delivery = await port.client.deliverContext({ ...identity, taskText: hook.readTask(), cwdHint: hook.cwd }, secret);
    const pack = agentConnectorContextForInjection(delivery);
    const control =
      ['PREPARED', 'EMPTY', 'UNAVAILABLE', 'INDEX_STALE', 'TIMEOUT'].includes(delivery.outcome) && delivery.runId !== null && delivery.exposureId !== null
        ? `[Sapilume control] runId=${delivery.runId}; baseExposureId=${delivery.exposureId}; tool=request_run_context`
        : null;
    if (control !== null && [...control].length > 256) throw new WorkBuddyProtocolError('WORKBUDDY_CONTEXT_CONTROL_TOO_LARGE');
    const context = control === null ? pack : pack === null ? control : `${control}\n\n${pack}`;
    let outcome: 'REPORTED' | 'FAILED' = 'FAILED';
    try {
      await port.writeResponse(context === null ? {} : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } });
      outcome = 'REPORTED';
    } finally {
      if (context !== null && delivery.runId !== null && delivery.exposureId !== null) {
        await port.client.reportContextHandoff(
          {
            ...identity,
            runId: delivery.runId,
            exposureId: delivery.exposureId,
            reportId: contextHandoffReportId(delivery.exposureId, outcome),
            handoff: outcome,
            observedAtMs: Date.now(),
          },
          secret,
        );
      }
    }
    return;
  }
  // Preflight before reading any native transcript. Acceptance rechecks revocation/deletion.
  const decision = await port.client.preflight(
    { ...identity, nativeTurnId: hook.child ? null : hook.turnId, eventKind: 'USER_PROMPT_SUBMITTED', cwdHint: hook.cwd },
    secret,
  );
  if (decision.captureEligible) {
    try {
      const range = await readPublishedRange(
        hook,
        port,
        async () =>
          (
            await port.client.preflight(
              { ...identity, nativeTurnId: hook.child ? null : hook.turnId, eventKind: 'USER_PROMPT_SUBMITTED', cwdHint: hook.cwd },
              secret,
            )
          ).captureEligible,
      );
      if (range === null) {
        await port.writeResponse({});
        return;
      }
      if (!range.active || range.missingReason !== null) throw new WorkBuddyProtocolError(range.missingReason ?? 'WORKBUDDY_BRANCH_RETIRED');
      if (hook.child) {
        const rootTurn = range.messages[0]?.nativeEvent?.parentTurnId;
        if (!rootTurn) throw new WorkBuddyProtocolError('WORKBUDDY_CHILD_ROOT_MISSING');
        // The child may finish before the parent's first Stop. Accept the exact
        // published parent USER first; a delegated input can never seed a Run.
        await handleWorkBuddyHook(
          {
            ...hook,
            event: 'Stop',
            child: false,
            agentId: null,
            turnId: rootTurn,
            transcriptPath: join(dirname(dirname(dirname(hook.transcriptPath))), `${hook.sessionId}.jsonl`),
          },
          { ...port, writeResponse: async () => {} },
        );
      }
      const selected = range.messages.filter((message) => message.role === 'USER' || hook.event === 'FinalStop' || hook.child);
      for (const [index, message] of selected.entries()) {
        if (message.text === null || message.text.length === 0 || message.missingReason !== null) {
          port.gap(message.missingReason ?? 'WORKBUDDY_EMPTY_NATIVE_TEXT');
          continue;
        }
        const eventKind = message.role === 'USER' ? 'USER_PROMPT_SUBMITTED' : 'ASSISTANT_STOP_OBSERVED';
        const eventIdentity = { ...identity, nativeTurnId: hook.child ? message.nativeEvent!.parentTurnId! : hook.turnId };
        const eligible = await port.client.preflight({ ...eventIdentity, eventKind, cwdHint: hook.cwd }, secret);
        if (!eligible.captureEligible) break;
        const acceptance = await port.client.event(
          {
            schemaVersion: 2,
            nativeEvent: message.nativeEvent ?? null,
            ...eventIdentity,
            eventKind,
            role: message.role,
            finality:
              message.role === 'USER'
                ? null
                : !hook.child && index === selected.length - 1 && hook.finalReason === 'completed'
                  ? 'TERMINAL'
                  : 'CONTINUATION_REQUESTED',
            bridgeRequestId: createHash('sha256')
              .update(JSON.stringify([hook.sessionId, hook.turnId, message.id]))
              .digest('hex'),
            cursor: null,
            gap: null,
            cwdHint: hook.cwd,
            payload: message.text,
            occurredAtMs: message.occurredAtMs,
            capturedAtMs: Date.now(),
          },
          secret,
        );
        if (!agentConnectorAcceptanceIsSuccessful(acceptance.outcome)) {
          port.gap(acceptance.outcome);
          break;
        }
      }
    } catch (error) {
      port.gap(error instanceof WorkBuddyProtocolError ? error.code : 'WORKBUDDY_TRANSCRIPT_READ_FAILED');
    }
  }
  if (hook.event === 'FinalStop' || hook.event === 'StopFailure') {
    await boundary(hook.event === 'FinalStop' && hook.finalReason === 'completed' ? 'TERMINAL' : 'UNKNOWN');
  }
  await port.writeResponse({});
}
