import { z } from 'zod';
import {
  NormalizedConversationHistoryReader,
  type NormalizedConversationHistorySession,
  type NormalizedConversationHistorySnapshot,
  type NormalizedConversationHistorySource,
  type NormalizedConversationHistoryTurn,
} from '../agent-connector/normalized-conversation-history-reader.js';

export const HERMES_HISTORY_READER_ID = 'hermes-session-export';
export const HERMES_HISTORY_READER_VERSION = 20_001;

const MAX_EXPORT_MESSAGES = 20_000;

export type HermesHistoryTurn = NormalizedConversationHistoryTurn;

export interface HermesHistorySnapshot extends NormalizedConversationHistorySnapshot<HermesHistoryTurn> {
  readonly source: 'SESSION_EXPORT';
}

export interface HermesHistorySession extends NormalizedConversationHistorySession {}

export interface HermesHistorySource extends NormalizedConversationHistorySource<HermesHistorySession, HermesHistoryTurn, HermesHistorySnapshot> {}

/** The public export omits compacted rows and cannot bind message ids to Hook turn ids. */
export class HermesConversationHistoryReader extends NormalizedConversationHistoryReader<HermesHistorySession, HermesHistoryTurn, HermesHistorySnapshot> {
  constructor(source: HermesHistorySource) {
    super(source, {
      readerId: HERMES_HISTORY_READER_ID,
      readerVersion: HERMES_HISTORY_READER_VERSION,
      errorPrefix: 'HERMES_HISTORY',
      rangeKey: (turn) => `message:${turn.turnId}`,
      events: () => [],
      unavailableMissingReason: () => 'HERMES_EXPORT_EVENT_UNAVAILABLE',
    });
  }
}

const HermesExportMessageSchema = z.object({
  id: z.number().int().positive().safe(),
  role: z.string().min(1).max(64),
});

export const HermesExportRecordSchema = z.object({
  /** `sessions export` emits the SessionDB session row, whose id is the native session id. */
  id: z.string().min(1).max(1_024),
  started_at: z.number().finite().nonnegative(),
  ended_at: z.number().finite().nonnegative().nullable().optional(),
  last_activity_at: z.number().finite().nonnegative().nullable().optional(),
  messages: z.array(HermesExportMessageSchema).max(MAX_EXPORT_MESSAGES),
});

export type HermesExportRecord = z.infer<typeof HermesExportRecordSchema>;

export function hermesExportSessionId(record: HermesExportRecord): string {
  return record.id;
}

/** Visible row ids remain range markers; none is an importable ConnectorTurn. */
export function hermesTurnsFromExport(nativeSessionId: string, raw: unknown): readonly HermesHistoryTurn[] {
  const parsed = HermesExportRecordSchema.safeParse(raw);
  if (!parsed.success || hermesExportSessionId(parsed.data) !== nativeSessionId) throw new Error('HERMES_EXPORT_INVALID');
  const ids = new Set<number>();
  const turns: HermesHistoryTurn[] = [{ turnId: 'active-export-only', missingReason: 'HERMES_EXPORT_OMITS_COMPACTED_MESSAGES' }];
  for (const message of parsed.data.messages) {
    if (ids.has(message.id)) throw new Error('HERMES_EXPORT_DUPLICATE_MESSAGE_ID');
    ids.add(message.id);
    const normalizedRole = message.role.toLowerCase();
    if (normalizedRole !== 'user' && normalizedRole !== 'assistant') continue;
    turns.push({
      turnId: String(message.id),
      missingReason: 'HERMES_EXPORT_TURN_ID_UNCORRELATED',
    });
  }
  return turns;
}
