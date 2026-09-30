import { ConversationHistoryRegistrationInvalid } from '../../modules/source-evidence/source-conversation-history-contract.js';
import { callHistoryReader } from '../../modules/source-evidence/source-conversation-history-reader.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';

interface HistorySessionReader {
  listSessions(input: {
    readonly agentRegistrationId: string;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<readonly { readonly nativeSessionId: string }[]>;
}

/** Shared registration mechanics; each adapter still owns its native reader, identity and surface. */
export function createNativeHistoryIntegration<Reader extends HistorySessionReader>(input: {
  readonly agentType: string;
  readonly surfaceId: string;
  readonly readerId: string;
  readonly readerVersion: number;
  readonly reader: Reader;
  readonly readerCancellationSettlementMs?: number | undefined;
  readonly history: SourceEvidence['conversationHistory'];
  readonly userId: () => string;
  readonly registration: (agentRegistrationId: string) => {
    readonly agentType: string;
    readonly connectorInstallationId: string | null;
  } | null;
}) {
  const streamInput = (
    identity: {
      readonly agentRegistrationId: string;
      readonly connectorInstallationId: string;
      readonly nativeSessionId: string;
    },
    userId = input.userId(),
  ) => ({
    userId,
    ...identity,
    surfaceId: input.surfaceId,
    readerId: input.readerId,
    readerVersion: input.readerVersion,
  });
  return {
    agentType: input.agentType,
    reader: input.reader,
    async discoverSessions(discovery: { readonly agentRegistrationId: string; readonly signal: AbortSignal; readonly deadlineAtMs: number }) {
      const registration = input.registration(discovery.agentRegistrationId);
      if (registration?.agentType !== input.agentType || registration.connectorInstallationId === null) {
        throw new ConversationHistoryRegistrationInvalid();
      }
      const userId = input.userId();
      input.history.assertHistoryReadAuthorized({ userId, agentRegistrationId: discovery.agentRegistrationId });
      const sessions =
        input.readerCancellationSettlementMs === undefined
          ? await input.reader.listSessions(discovery)
          : await callHistoryReader(
              discovery.signal,
              discovery.deadlineAtMs,
              (signal) => input.reader.listSessions({ ...discovery, signal }),
              input.readerCancellationSettlementMs,
            );
      for (const session of sessions) {
        input.history.registerHistoryStream(
          streamInput(
            {
              agentRegistrationId: discovery.agentRegistrationId,
              connectorInstallationId: registration.connectorInstallationId,
              nativeSessionId: session.nativeSessionId,
            },
            userId,
          ),
        );
      }
      return { discoveredSessionCount: sessions.length };
    },
    observeSession: (identity: { readonly agentRegistrationId: string; readonly connectorInstallationId: string; readonly nativeSessionId: string }) =>
      input.history.observeLiveSession(streamInput(identity)),
  };
}
