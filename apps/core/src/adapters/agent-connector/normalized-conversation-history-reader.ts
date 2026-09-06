import {
  historyEventContentCut,
  type ConversationHistoryEvent,
  type ConversationHistoryEventPage,
  type ConversationHistoryRangePage,
  type ConversationHistoryRangeReport,
  type ConversationHistoryReader,
} from '../../modules/source-evidence/source-conversation-history-contract.js';

const DEFAULT_SNAPSHOT_CACHE_MAX_BYTES = 64 * 1024 * 1024;

export interface NormalizedConversationHistoryTurn {
  readonly turnId: string;
  readonly missingReason: string | null;
}

export interface NormalizedConversationHistorySnapshot<TTurn extends NormalizedConversationHistoryTurn> {
  readonly nativeSessionId: string;
  readonly turns: readonly TTurn[];
}

export interface NormalizedConversationHistorySession {
  readonly nativeSessionId: string;
  readonly updatedAtMs: number | null;
}

export interface NormalizedConversationHistorySource<
  TSession extends NormalizedConversationHistorySession,
  TTurn extends NormalizedConversationHistoryTurn,
  TSnapshot extends NormalizedConversationHistorySnapshot<TTurn>,
> {
  listSessions(input: { readonly signal: AbortSignal; readonly deadlineAtMs: number }): Promise<readonly TSession[]>;
  read(input: { readonly nativeSessionId: string; readonly signal: AbortSignal; readonly deadlineAtMs: number }): Promise<TSnapshot>;
}

export interface NormalizedConversationHistoryReaderOptions<TTurn extends NormalizedConversationHistoryTurn> {
  readonly readerId: string;
  readonly readerVersion: number;
  readonly errorPrefix: string;
  readonly rangeKey: (turn: TTurn) => string;
  readonly events: (turn: TTurn) => readonly ConversationHistoryEvent[];
  readonly unavailableMissingReason: (turn: TTurn) => string;
  readonly snapshotCacheMaxBytes?: number | undefined;
}

interface PreparedConversationHistorySnapshot<TTurn, TSnapshot> {
  readonly snapshot: TSnapshot;
  readonly reports: readonly ConversationHistoryRangeReport[];
  readonly turnByRangeKey: ReadonlyMap<string, TTurn>;
  readonly byteLength: number;
}

/**
 * Canonical bounded paging and snapshot pinning for adapters whose native
 * history is a linear sequence of visible turns. Adapters supply only their
 * native parsing and fidelity mapping; this class owns the cursor/cache rules.
 */
export class NormalizedConversationHistoryReader<
  TSession extends NormalizedConversationHistorySession,
  TTurn extends NormalizedConversationHistoryTurn,
  TSnapshot extends NormalizedConversationHistorySnapshot<TTurn>,
> implements ConversationHistoryReader
{
  readonly readerId: string;
  readonly readerVersion: number;
  private readonly snapshots = new Map<string, PreparedConversationHistorySnapshot<TTurn, TSnapshot>>();
  private cachedSnapshotBytes = 0;
  private readonly snapshotCacheMaxBytes: number;

  constructor(
    private readonly source: NormalizedConversationHistorySource<TSession, TTurn, TSnapshot>,
    private readonly options: NormalizedConversationHistoryReaderOptions<TTurn>,
  ) {
    this.readerId = options.readerId;
    this.readerVersion = options.readerVersion;
    this.snapshotCacheMaxBytes = options.snapshotCacheMaxBytes ?? DEFAULT_SNAPSHOT_CACHE_MAX_BYTES;
  }

  listSessions(input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly TSession[]> {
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
    const result = this.page(snapshot.reports, this.offset(input.cursor), input.maxRanges, input.maxBytes);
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
    const turn = snapshot.turnByRangeKey.get(input.nativeRangeKey);
    if (turn === undefined) this.fail('RANGE_UNKNOWN');
    const result = this.page(this.options.events(turn), this.offset(input.cursor), input.maxEvents, input.maxBytes);
    return { events: result.values, nextCursor: result.nextCursor, complete: result.complete };
  }

  private offset(cursor: string | null): number {
    if (cursor === null) return 0;
    const match = /^offset:(0|[1-9]\d*)$/u.exec(cursor);
    if (match === null) return this.fail('CURSOR_INVALID');
    const value = Number(match[1]);
    if (!Number.isSafeInteger(value)) return this.fail('CURSOR_INVALID');
    return value;
  }

  private page<T>(
    items: readonly T[],
    start: number,
    maxItems: number,
    maxBytes: number,
  ): {
    readonly values: T[];
    readonly nextCursor: string | null;
    readonly complete: boolean;
  } {
    if (!Number.isSafeInteger(maxItems) || maxItems <= 0 || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      return this.fail('PAGE_BUDGET_INVALID');
    }
    if (start > items.length) return this.fail('CURSOR_INVALID');
    const values: T[] = [];
    let bytes = 0;
    for (let index = start; index < items.length && values.length < maxItems; index += 1) {
      const item = items[index]!;
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
      if (itemBytes > maxBytes) return this.fail('ITEM_TOO_LARGE');
      if (values.length > 0 && bytes + itemBytes > maxBytes) break;
      values.push(item);
      bytes += itemBytes;
    }
    const next = start + values.length;
    return { values, nextCursor: next === items.length ? null : `offset:${next}`, complete: next === items.length };
  }

  private report(turn: TTurn, nativeRangeKey: string, events: readonly ConversationHistoryEvent[]): ConversationHistoryRangeReport {
    if (events.length === 0) {
      return {
        nativeRangeKey,
        fidelity: 'UNAVAILABLE',
        missingReason: turn.missingReason ?? this.options.unavailableMissingReason(turn),
        compressionSource: null,
        estimatedLossNote: null,
        plannedEventCount: 0,
        contentSha256: null,
        contentByteLength: 0,
      };
    }
    return {
      nativeRangeKey,
      fidelity: turn.missingReason === null ? 'ORIGINAL_COMPLETE' : 'ORIGINAL_PARTIAL',
      missingReason: turn.missingReason,
      compressionSource: null,
      estimatedLossNote: null,
      plannedEventCount: events.length,
      ...historyEventContentCut(events),
    };
  }

  private async snapshot(
    input: {
      nativeSessionId: string;
      signal: AbortSignal;
      deadlineAtMs: number;
    },
    refresh: boolean,
  ): Promise<PreparedConversationHistorySnapshot<TTurn, TSnapshot>> {
    if (input.signal.aborted) this.fail('CANCELLED');
    if (Date.now() >= input.deadlineAtMs) this.fail('DEADLINE');
    const cached = refresh ? undefined : this.snapshots.get(input.nativeSessionId);
    if (cached !== undefined) {
      this.snapshots.delete(input.nativeSessionId);
      this.snapshots.set(input.nativeSessionId, cached);
    }
    if (cached !== undefined) return cached;
    const snapshot = await this.source.read(input);
    if (snapshot.nativeSessionId !== input.nativeSessionId) this.fail('SESSION_MISMATCH');
    return this.cache(snapshot);
  }

  private cache(snapshot: TSnapshot): PreparedConversationHistorySnapshot<TTurn, TSnapshot> {
    const reports: ConversationHistoryRangeReport[] = [];
    const turnByRangeKey = new Map<string, TTurn>();
    let rangeIndexBytes = 0;
    for (const turn of snapshot.turns) {
      const nativeRangeKey = this.options.rangeKey(turn);
      if (!turnByRangeKey.has(nativeRangeKey)) {
        turnByRangeKey.set(nativeRangeKey, turn);
        rangeIndexBytes += Buffer.byteLength(nativeRangeKey, 'utf8');
      }
      const events = this.options.events(turn);
      reports.push(this.report(turn, nativeRangeKey, events));
    }
    const byteLength = Buffer.byteLength(JSON.stringify(snapshot), 'utf8') + Buffer.byteLength(JSON.stringify(reports), 'utf8') + rangeIndexBytes;
    if (byteLength > this.snapshotCacheMaxBytes) this.fail('SNAPSHOT_TOO_LARGE');
    const prepared = { snapshot, reports, turnByRangeKey, byteLength };
    const replaced = this.snapshots.get(snapshot.nativeSessionId);
    if (replaced !== undefined) this.cachedSnapshotBytes -= replaced.byteLength;
    this.snapshots.delete(snapshot.nativeSessionId);
    this.snapshots.set(snapshot.nativeSessionId, prepared);
    this.cachedSnapshotBytes += byteLength;
    while (this.cachedSnapshotBytes > this.snapshotCacheMaxBytes) {
      const oldestKey = this.snapshots.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.snapshots.get(oldestKey)!;
      this.snapshots.delete(oldestKey);
      this.cachedSnapshotBytes -= oldest.byteLength;
    }
    return prepared;
  }

  private fail(code: string): never {
    throw new Error(`${this.options.errorPrefix}_${code}`);
  }
}
