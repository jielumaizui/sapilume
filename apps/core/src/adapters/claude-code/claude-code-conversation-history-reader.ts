import {
  historyEventContentCut,
  type ConversationHistoryEvent,
  type ConversationHistoryEventPage,
  type ConversationHistoryRangePage,
  type ConversationHistoryRangeReport,
  type ConversationHistoryReader,
} from '../../modules/source-evidence/source-conversation-history-contract.js';

export const CLAUDE_CODE_HISTORY_READER_ID = 'claude-code-transcript-history';
export const CLAUDE_CODE_HISTORY_READER_VERSION = 2_001_231;
const CLAUDE_CODE_HISTORY_SNAPSHOT_CACHE_MAX_BYTES = 64 * 1024 * 1024;

export interface ClaudeCodeTranscriptTurn {
  readonly turnId: string;
  readonly role: 'USER' | 'ASSISTANT';
  readonly text: string | null;
  readonly occurredAtMs: number | null;
  readonly missingReason: string | null;
}

export interface ClaudeCodeTranscriptSnapshot {
  readonly nativeSessionId: string;
  readonly source: 'TRANSCRIPT_JSONL';
  readonly turns: readonly ClaudeCodeTranscriptTurn[];
}

export interface ClaudeCodeHistorySession {
  readonly nativeSessionId: string;
  readonly updatedAtMs: number | null;
}

export interface ClaudeCodeHistorySource {
  listSessions(input: { readonly signal: AbortSignal; readonly deadlineAtMs: number }): Promise<readonly ClaudeCodeHistorySession[]>;
  read(input: {
    readonly nativeSessionId: string;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<ClaudeCodeTranscriptSnapshot>;
}

function offset(cursor: string | null): number {
  if (cursor === null) return 0;
  const match = /^offset:(0|[1-9]\d*)$/.exec(cursor);
  if (match === null) throw new Error('CLAUDE_CODE_HISTORY_CURSOR_INVALID');
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value)) throw new Error('CLAUDE_CODE_HISTORY_CURSOR_INVALID');
  return value;
}

function event(turn: ClaudeCodeTranscriptTurn): ConversationHistoryEvent[] {
  if (turn.text === null) return [];
  return [{
    nativeTurnId: turn.turnId,
    eventKind: turn.role === 'USER' ? 'USER_PROMPT_SUBMITTED' : 'ASSISTANT_STOP_OBSERVED',
    payload: turn.text,
    occurredAtMs: turn.occurredAtMs,
    stopCycle: turn.role === 'ASSISTANT' ? 1 : null,
  }];
}

function report(turn: ClaudeCodeTranscriptTurn): ConversationHistoryRangeReport {
  const events = event(turn);
  if (events.length === 0) {
    return {
      nativeRangeKey: `entry:${turn.turnId}`,
      fidelity: 'UNAVAILABLE',
      missingReason: turn.missingReason ?? 'CLAUDE_TRANSCRIPT_EVENT_UNAVAILABLE',
      compressionSource: null,
      estimatedLossNote: null,
      plannedEventCount: 0,
      contentSha256: null,
      contentByteLength: 0,
    };
  }
  return {
    nativeRangeKey: `entry:${turn.turnId}`,
    fidelity: turn.missingReason === null ? 'ORIGINAL_COMPLETE' : 'ORIGINAL_PARTIAL',
    missingReason: turn.missingReason,
    compressionSource: null,
    estimatedLossNote: null,
    plannedEventCount: events.length,
    ...historyEventContentCut(events),
  };
}

function page<T>(items: readonly T[], start: number, maxItems: number, maxBytes: number): {
  readonly values: T[];
  readonly nextCursor: string | null;
  readonly complete: boolean;
} {
  if (!Number.isSafeInteger(maxItems) || maxItems <= 0 || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('CLAUDE_CODE_HISTORY_PAGE_BUDGET_INVALID');
  }
  if (start > items.length) throw new Error('CLAUDE_CODE_HISTORY_CURSOR_INVALID');
  const values: T[] = [];
  let bytes = 0;
  for (let index = start; index < items.length && values.length < maxItems; index += 1) {
    const item = items[index]!;
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    if (itemBytes > maxBytes) throw new Error('CLAUDE_CODE_HISTORY_ITEM_TOO_LARGE');
    if (values.length > 0 && bytes + itemBytes > maxBytes) break;
    values.push(item);
    bytes += itemBytes;
  }
  const next = start + values.length;
  return { values, nextCursor: next === items.length ? null : `offset:${next}`, complete: next === items.length };
}

/** Bounded SourceEvidence reader for Claude Code's official JSONL transcripts. */
export class ClaudeCodeConversationHistoryReader implements ConversationHistoryReader {
  readonly readerId = CLAUDE_CODE_HISTORY_READER_ID;
  readonly readerVersion = CLAUDE_CODE_HISTORY_READER_VERSION;
  private readonly snapshots = new Map<string, { readonly snapshot: ClaudeCodeTranscriptSnapshot; readonly byteLength: number }>();
  private cachedSnapshotBytes = 0;

  constructor(private readonly source: ClaudeCodeHistorySource) {}

  listSessions(input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly ClaudeCodeHistorySession[]> {
    return this.source.listSessions(input);
  }

  async describeRanges(input: {
    nativeSessionId: string;
    cursor: string | null;
    signal: AbortSignal;
    deadlineAtMs: number;
    maxRanges: number;
    maxBytes: number;
  }): Promise<ConversationHistoryRangePage> {
    const snapshot = await this.snapshot(input, input.cursor === null);
    const result = page(snapshot.turns.map(report), offset(input.cursor), input.maxRanges, input.maxBytes);
    return { ranges: result.values, nextCursor: result.nextCursor, complete: result.complete };
  }

  async readRangeEvents(input: {
    nativeSessionId: string;
    nativeRangeKey: string;
    cursor: string | null;
    signal: AbortSignal;
    deadlineAtMs: number;
    maxEvents: number;
    maxBytes: number;
  }): Promise<ConversationHistoryEventPage> {
    const snapshot = await this.snapshot(input, false);
    const turn = snapshot.turns.find(({ turnId }) => `entry:${turnId}` === input.nativeRangeKey);
    if (turn === undefined) throw new Error('CLAUDE_CODE_HISTORY_RANGE_UNKNOWN');
    const result = page(event(turn), offset(input.cursor), input.maxEvents, input.maxBytes);
    return { events: result.values, nextCursor: result.nextCursor, complete: result.complete };
  }

  private async snapshot(input: {
    nativeSessionId: string;
    signal: AbortSignal;
    deadlineAtMs: number;
  }, refresh: boolean): Promise<ClaudeCodeTranscriptSnapshot> {
    if (input.signal.aborted) throw new Error('CLAUDE_CODE_HISTORY_CANCELLED');
    if (Date.now() >= input.deadlineAtMs) throw new Error('CLAUDE_CODE_HISTORY_DEADLINE');
    const cached = refresh ? undefined : this.snapshots.get(input.nativeSessionId);
    if (cached !== undefined) {
      this.snapshots.delete(input.nativeSessionId);
      this.snapshots.set(input.nativeSessionId, cached);
    }
    const snapshot = cached?.snapshot ?? await this.source.read(input);
    if (snapshot.nativeSessionId !== input.nativeSessionId) throw new Error('CLAUDE_CODE_HISTORY_SESSION_MISMATCH');
    if (cached === undefined) this.cache(snapshot);
    return snapshot;
  }

  private cache(snapshot: ClaudeCodeTranscriptSnapshot): void {
    const byteLength = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    if (byteLength > CLAUDE_CODE_HISTORY_SNAPSHOT_CACHE_MAX_BYTES) {
      throw new Error('CLAUDE_CODE_HISTORY_SNAPSHOT_TOO_LARGE');
    }
    const replaced = this.snapshots.get(snapshot.nativeSessionId);
    if (replaced !== undefined) this.cachedSnapshotBytes -= replaced.byteLength;
    this.snapshots.delete(snapshot.nativeSessionId);
    this.snapshots.set(snapshot.nativeSessionId, { snapshot, byteLength });
    this.cachedSnapshotBytes += byteLength;
    while (this.cachedSnapshotBytes > CLAUDE_CODE_HISTORY_SNAPSHOT_CACHE_MAX_BYTES) {
      const oldestKey = this.snapshots.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.snapshots.get(oldestKey)!;
      this.snapshots.delete(oldestKey);
      this.cachedSnapshotBytes -= oldest.byteLength;
    }
  }
}
