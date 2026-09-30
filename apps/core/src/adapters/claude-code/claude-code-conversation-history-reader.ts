import type { ConversationHistoryEvent } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  NormalizedConversationHistoryReader,
  type NormalizedConversationHistorySession,
  type NormalizedConversationHistorySnapshot,
  type NormalizedConversationHistorySource,
  type NormalizedConversationHistoryTurn,
} from '../agent-connector/normalized-conversation-history-reader.js';

export const CLAUDE_CODE_HISTORY_READER_ID = 'claude-code-transcript-history';
export const CLAUDE_CODE_HISTORY_READER_VERSION = 2_001_232;

export interface ClaudeCodeTranscriptTurn extends NormalizedConversationHistoryTurn {
  readonly role: 'USER' | 'ASSISTANT';
  readonly nativeTurnId: string;
  readonly text: string | null;
  readonly occurredAtMs: number | null;
}

export interface ClaudeCodeTranscriptSnapshot extends NormalizedConversationHistorySnapshot<ClaudeCodeTranscriptTurn> {
  readonly source: 'TRANSCRIPT_JSONL';
}

export interface ClaudeCodeHistorySession extends NormalizedConversationHistorySession {}

export interface ClaudeCodeHistorySource
  extends NormalizedConversationHistorySource<ClaudeCodeHistorySession, ClaudeCodeTranscriptTurn, ClaudeCodeTranscriptSnapshot> {}

function events(turn: ClaudeCodeTranscriptTurn): readonly ConversationHistoryEvent[] {
  if (turn.text === null) return [];
  return [
    {
      nativeTurnId: turn.nativeTurnId,
      eventKind: turn.role === 'USER' ? 'USER_PROMPT_SUBMITTED' : 'ASSISTANT_STOP_OBSERVED',
      payload: turn.text,
      occurredAtMs: turn.occurredAtMs,
      stopCycle: turn.role === 'ASSISTANT' ? 1 : null,
    },
  ];
}

/** Bounded SourceEvidence reader for Claude Code's official JSONL transcripts. */
export class ClaudeCodeConversationHistoryReader extends NormalizedConversationHistoryReader<
  ClaudeCodeHistorySession,
  ClaudeCodeTranscriptTurn,
  ClaudeCodeTranscriptSnapshot
> {
  constructor(source: ClaudeCodeHistorySource) {
    super(source, {
      readerId: CLAUDE_CODE_HISTORY_READER_ID,
      readerVersion: CLAUDE_CODE_HISTORY_READER_VERSION,
      errorPrefix: 'CLAUDE_CODE_HISTORY',
      rangeKey: (turn) => `entry:${turn.turnId}`,
      events,
      unavailableMissingReason: () => 'CLAUDE_TRANSCRIPT_EVENT_UNAVAILABLE',
    });
  }
}
