import {
  historyEventContentCut,
  type ConversationHistoryEvent,
  type ConversationHistoryEventPage,
  type ConversationHistoryRangePage,
  type ConversationHistoryRangeReport,
  type ConversationHistoryReader,
} from '../../modules/source-evidence/source-conversation-history-contract.js';

export const CODEX_HISTORY_READER_ID = 'codex-thread-history';
export const CODEX_HISTORY_READER_VERSION = 147_000;
const CODEX_HISTORY_SNAPSHOT_CACHE_MAX_BYTES = 64 * 1024 * 1024;

export interface CodexHistoryTurn {
  readonly turnId: string;
  readonly occurredAtMs: number | null;
  readonly userText: string | null;
  readonly assistantText: string | null;
  readonly missingReason: string | null;
}

export interface CodexHistorySnapshot {
  readonly nativeSessionId: string;
  readonly source: 'THREAD_READ' | 'ROLLOUT_JSONL';
  readonly turns: readonly CodexHistoryTurn[];
}

export interface CodexHistorySession {
  readonly nativeSessionId: string;
  readonly archived: boolean;
  readonly updatedAtMs: number | null;
}

export interface CodexHistorySource {
  listSessions(input: {
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<readonly CodexHistorySession[]>;
  read(input: {
    readonly nativeSessionId: string;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<CodexHistorySnapshot>;
}

function offset(cursor: string | null): number {
  if (cursor === null) return 0;
  const match = /^offset:(0|[1-9]\d*)$/.exec(cursor);
  if (match === null) throw new Error('CODEX_HISTORY_CURSOR_INVALID');
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value)) throw new Error('CODEX_HISTORY_CURSOR_INVALID');
  return value;
}

function events(turn: CodexHistoryTurn): ConversationHistoryEvent[] {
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

function report(turn: CodexHistoryTurn): ConversationHistoryRangeReport {
  const turnEvents = events(turn);
  const plannedEventCount = turnEvents.length;
  if (plannedEventCount === 0) {
    return {
      nativeRangeKey: `turn:${turn.turnId}`,
      fidelity: 'UNAVAILABLE',
      missingReason: turn.missingReason ?? 'NO_TEXT_CONVERSATION_EVENTS',
      compressionSource: null,
      estimatedLossNote: null,
      plannedEventCount: 0,
      contentSha256: null,
      contentByteLength: 0,
    };
  }
  return {
    nativeRangeKey: `turn:${turn.turnId}`,
    fidelity: turn.missingReason === null ? 'ORIGINAL_COMPLETE' : 'ORIGINAL_PARTIAL',
    missingReason: turn.missingReason,
    compressionSource: null,
    estimatedLossNote: null,
    plannedEventCount,
    ...historyEventContentCut(turnEvents),
  };
}

function page<T>(
  items: readonly T[],
  start: number,
  maxItems: number,
  maxBytes: number,
): { values: T[]; nextCursor: string | null; complete: boolean } {
  if (!Number.isSafeInteger(maxItems) || maxItems <= 0 || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('CODEX_HISTORY_PAGE_BUDGET_INVALID');
  }
  if (start > items.length) throw new Error('CODEX_HISTORY_CURSOR_INVALID');
  const values: T[] = [];
  let bytes = 0;
  for (let index = start; index < items.length && values.length < maxItems; index += 1) {
    const item = items[index]!;
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    if (itemBytes > maxBytes) throw new Error('CODEX_HISTORY_ITEM_TOO_LARGE');
    if (values.length > 0 && bytes + itemBytes > maxBytes) break;
    values.push(item);
    bytes += itemBytes;
  }
  const next = start + values.length;
  const complete = next === items.length;
  return { values, nextCursor: complete ? null : `offset:${next}`, complete };
}

export class CodexConversationHistoryReader implements ConversationHistoryReader {
  readonly readerId = CODEX_HISTORY_READER_ID;
  readonly readerVersion = CODEX_HISTORY_READER_VERSION;

  private readonly snapshots = new Map<
    string,
    { readonly snapshot: CodexHistorySnapshot; readonly byteLength: number }
  >();
  private cachedSnapshotBytes = 0;

  constructor(private readonly source: CodexHistorySource) {}

  listSessions(input: {
    signal: AbortSignal;
    deadlineAtMs: number;
  }): Promise<readonly CodexHistorySession[]> {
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
    const turn = snapshot.turns.find(({ turnId }) => `turn:${turnId}` === input.nativeRangeKey);
    if (turn === undefined) throw new Error('CODEX_HISTORY_RANGE_UNKNOWN');
    const result = page(events(turn), offset(input.cursor), input.maxEvents, input.maxBytes);
    return { events: result.values, nextCursor: result.nextCursor, complete: result.complete };
  }

  private async snapshot(input: {
    nativeSessionId: string;
    signal: AbortSignal;
    deadlineAtMs: number;
  }, refresh: boolean): Promise<CodexHistorySnapshot> {
    if (input.signal.aborted) throw new Error('CODEX_HISTORY_CANCELLED');
    if (Date.now() >= input.deadlineAtMs) throw new Error('CODEX_HISTORY_DEADLINE');
    const cached = refresh ? undefined : this.snapshots.get(input.nativeSessionId);
    if (cached !== undefined) {
      this.snapshots.delete(input.nativeSessionId);
      this.snapshots.set(input.nativeSessionId, cached);
    }
    const snapshot = cached?.snapshot ?? await this.source.read(input);
    if (snapshot.nativeSessionId !== input.nativeSessionId) {
      throw new Error('CODEX_HISTORY_SESSION_MISMATCH');
    }
    if (cached === undefined) {
      const byteLength = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
      if (byteLength > CODEX_HISTORY_SNAPSHOT_CACHE_MAX_BYTES) {
        throw new Error('CODEX_HISTORY_SNAPSHOT_TOO_LARGE');
      }
      const replaced = this.snapshots.get(input.nativeSessionId);
      if (replaced !== undefined) this.cachedSnapshotBytes -= replaced.byteLength;
      this.snapshots.delete(input.nativeSessionId);
      this.snapshots.set(input.nativeSessionId, { snapshot, byteLength });
      this.cachedSnapshotBytes += byteLength;
      while (this.cachedSnapshotBytes > CODEX_HISTORY_SNAPSHOT_CACHE_MAX_BYTES) {
        const oldestKey = this.snapshots.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = this.snapshots.get(oldestKey)!;
        this.snapshots.delete(oldestKey);
        this.cachedSnapshotBytes -= oldest.byteLength;
      }
    }
    return snapshot;
  }
}
