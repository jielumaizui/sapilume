import { isClineSyntheticUserMetadata } from '@sapilume/contracts/cline-connector-extension-contract';
import { z } from 'zod';
import { type ConversationHistoryEvent, HISTORY_EVENT_PAGE_MAX_BYTES } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  NormalizedConversationHistoryReader,
  type NormalizedConversationHistorySession,
  type NormalizedConversationHistorySnapshot,
  type NormalizedConversationHistorySource,
  type NormalizedConversationHistoryTurn,
} from '../agent-connector/normalized-conversation-history-reader.js';

export const CLINE_HISTORY_READER_ID = 'cline-session-messages';
export const CLINE_HISTORY_READER_VERSION = 300_057;
const MAX_MESSAGES = 20_000;
const MAX_VISIBLE_TEXT_BYTES = HISTORY_EVENT_PAGE_MAX_BYTES - 8 * 1024;
const INTERMEDIATE_TEXT_REASON = 'CLINE_MESSAGES_INTERMEDIATE_TEXT_UNAVAILABLE';

export interface ClineHistoryTurn extends NormalizedConversationHistoryTurn {
  readonly role: 'USER' | 'ASSISTANT';
  readonly nativeTurnId: string;
  readonly text: string | null;
  readonly occurredAtMs: number | null;
}
export interface ClineHistorySnapshot extends NormalizedConversationHistorySnapshot<ClineHistoryTurn> {
  readonly source: 'SESSION_MESSAGES';
}
export interface ClineHistorySession extends NormalizedConversationHistorySession {}
export interface ClineHistorySource extends NormalizedConversationHistorySource<ClineHistorySession, ClineHistoryTurn, ClineHistorySnapshot> {}

function events(turn: ClineHistoryTurn): readonly ConversationHistoryEvent[] {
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
/** Bounded reader for Cline's public session manifest and exported messages file. */
export class ClineConversationHistoryReader extends NormalizedConversationHistoryReader<ClineHistorySession, ClineHistoryTurn, ClineHistorySnapshot> {
  constructor(source: ClineHistorySource) {
    super(source, {
      readerId: CLINE_HISTORY_READER_ID,
      readerVersion: CLINE_HISTORY_READER_VERSION,
      errorPrefix: 'CLINE_HISTORY',
      rangeKey: (turn) => `message:${turn.turnId}`,
      events,
      unavailableMissingReason: () => 'CLINE_MESSAGES_EVENT_UNAVAILABLE',
    });
  }
}

const contentPart = z.object({ type: z.string().min(1), text: z.string().optional() }).passthrough();
const message = z
  .object({
    id: z.string().min(1).max(1_024),
    role: z.string().min(1).max(64),
    content: z.array(contentPart).max(4_096),
    ts: z.number().finite().nonnegative().optional(),
  })
  .passthrough();
export const ClineMessagesSchema = z.object({ sessionId: z.string().min(1).max(1_024), messages: z.array(message).max(MAX_MESSAGES) }).passthrough();
export const ClineSessionManifestSchema = z
  .object({
    session_id: z.string().min(1).max(1_024),
    messages_path: z
      .string()
      .min(1)
      .max(16 * 1024),
    started_at: z.iso.datetime().optional(),
    ended_at: z.iso.datetime().nullable().optional(),
  })
  .passthrough();
function visibleText(parts: readonly z.infer<typeof contentPart>[]): {
  readonly text: string | null;
  readonly missingReason: string | null;
} {
  let text: string | null = null;
  let omittedNonText = false;
  for (const part of parts) {
    if (part.type === 'text' && typeof part.text === 'string') text = text === null ? part.text : `${text}\n${part.text}`;
    else omittedNonText = true;
  }
  if (text === null) return { text: null, missingReason: 'CLINE_MESSAGES_VISIBLE_TEXT_UNAVAILABLE' };
  return Buffer.byteLength(text, 'utf8') <= MAX_VISIBLE_TEXT_BYTES
    ? { text, missingReason: omittedNonText ? 'CLINE_MESSAGES_NON_TEXT_PART_OMITTED' : null }
    : { text: null, missingReason: 'CLINE_MESSAGES_VISIBLE_TEXT_TOO_LARGE' };
}
/** Excludes tool payloads while reporting any omitted user-visible assistant text. */
export function clineTurnsFromMessages(nativeSessionId: string, raw: unknown): readonly ClineHistoryTurn[] {
  const parsed = ClineMessagesSchema.safeParse(raw);
  if (!parsed.success || parsed.data.sessionId !== nativeSessionId) throw new Error('CLINE_MESSAGES_INVALID');
  const ids = new Set<string>();
  const turns: ClineHistoryTurn[] = [];
  const terminalCounts = new Map<string, number>();
  let ambiguousTerminal = false;
  let userTurnId: string | null = null;
  for (const item of parsed.data.messages) {
    if (ids.has(item.id)) throw new Error('CLINE_MESSAGES_DUPLICATE_MESSAGE_ID');
    ids.add(item.id);
    const role = item.role.toLowerCase();
    if (role !== 'user' && role !== 'assistant') continue;
    if (role === 'user' && (isClineSyntheticUserMetadata(item['metadata']) || item.content.some((part) => part.type === 'tool_result'))) continue;
    if (role === 'assistant' && item.content.some((part) => part.type === 'tool_use')) {
      if (item.content.some((part) => part.type === 'text' && typeof part.text === 'string' && part.text.length > 0)) {
        turns.push({
          turnId: item.id,
          role: 'ASSISTANT',
          nativeTurnId: userTurnId ?? item.id,
          text: null,
          occurredAtMs: item.ts === undefined ? null : Math.round(item.ts),
          missingReason: INTERMEDIATE_TEXT_REASON,
        });
      }
      continue;
    }
    if (role === 'user') userTurnId = item.id;
    const visible = visibleText(item.content);
    if (role === 'assistant') {
      const nativeTurnId = userTurnId ?? item.id;
      const count = (terminalCounts.get(nativeTurnId) ?? 0) + 1;
      terminalCounts.set(nativeTurnId, count);
      if (count > 1) ambiguousTerminal = true;
    }
    turns.push({
      turnId: item.id,
      role: role === 'user' ? 'USER' : 'ASSISTANT',
      nativeTurnId: userTurnId ?? item.id,
      text: userTurnId === null ? null : visible.text,
      occurredAtMs: item.ts === undefined ? null : Math.round(item.ts),
      missingReason: userTurnId === null ? 'CLINE_MESSAGES_USER_TURN_UNAVAILABLE' : visible.missingReason,
    });
  }
  if (!ambiguousTerminal) return turns;
  return turns.map((turn) =>
    turn.role === 'ASSISTANT' && (terminalCounts.get(turn.nativeTurnId) ?? 0) > 1
      ? { ...turn, text: null, missingReason: 'CLINE_MESSAGES_TERMINAL_AMBIGUOUS' }
      : turn,
  );
}
