import type { ConversationHistoryEvent } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  NormalizedConversationHistoryReader,
  type NormalizedConversationHistorySession,
  type NormalizedConversationHistorySnapshot,
  type NormalizedConversationHistorySource,
  type NormalizedConversationHistoryTurn,
} from '../agent-connector/normalized-conversation-history-reader.js';

export const CODEX_HISTORY_READER_ID = 'codex-thread-history';
export const CODEX_HISTORY_READER_VERSION = 147_000;

export interface CodexHistoryTurn extends NormalizedConversationHistoryTurn {
  readonly occurredAtMs: number | null;
  readonly userText: string | null;
  readonly assistantText: string | null;
}

export interface CodexHistorySnapshot extends NormalizedConversationHistorySnapshot<CodexHistoryTurn> {
  readonly source: 'THREAD_READ' | 'ROLLOUT_JSONL';
}

export interface CodexHistorySession extends NormalizedConversationHistorySession {
  readonly archived: boolean;
}

export interface CodexHistorySource extends NormalizedConversationHistorySource<
  CodexHistorySession,
  CodexHistoryTurn,
  CodexHistorySnapshot
> {}

function events(turn: CodexHistoryTurn): readonly ConversationHistoryEvent[] {
  const result: ConversationHistoryEvent[] = [];
  if (turn.userText !== null) {
    result.push({
      nativeTurnId: turn.turnId,
      eventKind: 'USER_PROMPT_SUBMITTED',
      payload: turn.userText,
      occurredAtMs: turn.occurredAtMs,
      stopCycle: null,
    });
  }
  if (turn.assistantText !== null) {
    result.push({
      nativeTurnId: turn.turnId,
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      payload: turn.assistantText,
      occurredAtMs: turn.occurredAtMs,
      stopCycle: 1,
    });
  }
  return result;
}

/** Bounded reader for public Codex thread reads and rollout JSONL. */
export class CodexConversationHistoryReader extends NormalizedConversationHistoryReader<
  CodexHistorySession,
  CodexHistoryTurn,
  CodexHistorySnapshot
> {
  constructor(source: CodexHistorySource) {
    super(source, {
      readerId: CODEX_HISTORY_READER_ID,
      readerVersion: CODEX_HISTORY_READER_VERSION,
      errorPrefix: 'CODEX_HISTORY',
      rangeKey: (turn) => `turn:${turn.turnId}`,
      events,
      unavailableMissingReason: () => 'NO_TEXT_CONVERSATION_EVENTS',
    });
  }
}
