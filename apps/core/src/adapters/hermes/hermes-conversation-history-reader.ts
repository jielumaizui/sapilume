import { z } from 'zod';
import { HISTORY_EVENT_PAGE_MAX_BYTES, type ConversationHistoryEvent } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  NormalizedConversationHistoryReader,
  type NormalizedConversationHistorySession,
  type NormalizedConversationHistorySnapshot,
  type NormalizedConversationHistorySource,
  type NormalizedConversationHistoryTurn,
} from '../agent-connector/normalized-conversation-history-reader.js';

export const HERMES_HISTORY_READER_ID = 'hermes-session-export';
export const HERMES_HISTORY_READER_VERSION = 20_000;

const MAX_EXPORT_MESSAGES = 20_000;
const MAX_VISIBLE_TEXT_BYTES = HISTORY_EVENT_PAGE_MAX_BYTES - 8 * 1024;

export interface HermesHistoryTurn extends NormalizedConversationHistoryTurn {
  readonly role: 'USER' | 'ASSISTANT';
  readonly nativeTurnId: string;
  readonly text: string | null;
  readonly occurredAtMs: number | null;
}

export interface HermesHistorySnapshot extends NormalizedConversationHistorySnapshot<HermesHistoryTurn> {
  readonly source: 'SESSION_EXPORT';
}

export interface HermesHistorySession extends NormalizedConversationHistorySession {}

export interface HermesHistorySource extends NormalizedConversationHistorySource<HermesHistorySession, HermesHistoryTurn, HermesHistorySnapshot> {}

function events(turn: HermesHistoryTurn): readonly ConversationHistoryEvent[] {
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

/** Bounded reader for Hermes' documented public JSONL session export. */
export class HermesConversationHistoryReader extends NormalizedConversationHistoryReader<HermesHistorySession, HermesHistoryTurn, HermesHistorySnapshot> {
  constructor(source: HermesHistorySource) {
    super(source, {
      readerId: HERMES_HISTORY_READER_ID,
      readerVersion: HERMES_HISTORY_READER_VERSION,
      errorPrefix: 'HERMES_HISTORY',
      rangeKey: (turn) => `message:${turn.turnId}`,
      events,
      unavailableMissingReason: () => 'HERMES_EXPORT_EVENT_UNAVAILABLE',
    });
  }
}

const HermesExportMessageSchema = z.object({
  /** Hermes SessionDB exports the SQLite integer message id. */
  id: z.number().int().positive().safe(),
  role: z.string().min(1).max(64),
  content: z.string().nullable().optional(),
  /** Hermes SessionDB stores the public export timestamp as Unix seconds. */
  timestamp: z.number().finite().nonnegative(),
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

function visibleText(content: string | null | undefined): {
  readonly text: string | null;
  readonly missingReason: string | null;
} {
  if (content === undefined || content === null) {
    return { text: null, missingReason: 'HERMES_EXPORT_VISIBLE_TEXT_UNAVAILABLE' };
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_VISIBLE_TEXT_BYTES) {
    return { text: null, missingReason: 'HERMES_EXPORT_VISIBLE_TEXT_TOO_LARGE' };
  }
  return { text: content, missingReason: null };
}

function occurredAtMs(message: z.infer<typeof HermesExportMessageSchema>): number {
  return Math.round(message.timestamp * 1_000);
}

/** Ignores api_content and every non-user/assistant role so injected Context never becomes source history. */
export function hermesTurnsFromExport(nativeSessionId: string, raw: unknown): readonly HermesHistoryTurn[] {
  const parsed = HermesExportRecordSchema.safeParse(raw);
  if (!parsed.success || hermesExportSessionId(parsed.data) !== nativeSessionId) throw new Error('HERMES_EXPORT_INVALID');
  const ids = new Set<number>();
  const turns: HermesHistoryTurn[] = [];
  for (const message of parsed.data.messages) {
    if (ids.has(message.id)) throw new Error('HERMES_EXPORT_DUPLICATE_MESSAGE_ID');
    ids.add(message.id);
    const normalizedRole = message.role.toLowerCase();
    if (normalizedRole !== 'user' && normalizedRole !== 'assistant') continue;
    const visible = visibleText(message.content);
    turns.push({
      turnId: String(message.id),
      role: normalizedRole === 'user' ? 'USER' : 'ASSISTANT',
      nativeTurnId: String(message.id),
      text: visible.text,
      occurredAtMs: occurredAtMs(message),
      missingReason: visible.missingReason,
    });
  }
  return turns;
}
