import { z } from 'zod';
import { type ConversationHistoryEvent, HISTORY_EVENT_PAGE_MAX_BYTES } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  NormalizedConversationHistoryReader,
  type NormalizedConversationHistorySession,
  type NormalizedConversationHistorySnapshot,
  type NormalizedConversationHistorySource,
  type NormalizedConversationHistoryTurn,
} from '../agent-connector/normalized-conversation-history-reader.js';
import { openClawPublicConfigPlatform } from './openclaw-platform-composition.js';

// Persisted stream identity stays stable: SDK events preserve the same JSONL
// record graph, run marker, range keys, and payload projection.
export const OPENCLAW_HISTORY_READER_ID = 'openclaw-session-jsonl-v2026.9.4';
export const OPENCLAW_HISTORY_READER_VERSION = 2026090401;
const MAX_JSONL_RECORDS = 40_000;
const MAX_VISIBLE_TEXT_BYTES = HISTORY_EVENT_PAGE_MAX_BYTES - 8 * 1024;
const BOOTSTRAP_MARKER = 'openclaw:bootstrap-context:full';
const LIVENESS_BATCH_RECORDS = 256;

export interface OpenClawHistoryReadControl {
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number;
}

export function assertOpenClawHistoryLive(control: OpenClawHistoryReadControl): void {
  if (control.signal.aborted) throw new Error('OPENCLAW_HISTORY_CANCELLED');
  if (Date.now() >= control.deadlineAtMs) throw new Error('OPENCLAW_HISTORY_DEADLINE');
}

function assertBatchLive(control: OpenClawHistoryReadControl, ordinal: number): void {
  if (ordinal % LIVENESS_BATCH_RECORDS === 0) assertOpenClawHistoryLive(control);
}

export interface OpenClawHistoryTurn extends NormalizedConversationHistoryTurn {
  readonly role: 'USER' | 'ASSISTANT';
  readonly nativeTurnId: string;
  readonly text: string | null;
  readonly occurredAtMs: number | null;
}
export interface OpenClawHistorySession extends NormalizedConversationHistorySession {
  readonly transcriptSessionId: string;
}
export interface OpenClawHistorySnapshot extends NormalizedConversationHistorySnapshot<OpenClawHistoryTurn> {
  readonly source: 'PUBLIC_TRANSCRIPT_SDK';
}
export interface OpenClawHistorySource extends NormalizedConversationHistorySource<OpenClawHistorySession, OpenClawHistoryTurn, OpenClawHistorySnapshot> {}

function events(turn: OpenClawHistoryTurn): readonly ConversationHistoryEvent[] {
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

/** Only exact runId marker + parent lineage becomes importable history. */
export class OpenClawConversationHistoryReader extends NormalizedConversationHistoryReader<
  OpenClawHistorySession,
  OpenClawHistoryTurn,
  OpenClawHistorySnapshot
> {
  constructor(source: OpenClawHistorySource) {
    super(source, {
      readerId: OPENCLAW_HISTORY_READER_ID,
      readerVersion: OPENCLAW_HISTORY_READER_VERSION,
      errorPrefix: 'OPENCLAW_HISTORY',
      rangeKey: (turn) => `run:${turn.nativeTurnId}:${turn.role}`,
      events,
      unavailableMissingReason: () => 'OPENCLAW_JSONL_EVENT_UNAVAILABLE',
    });
  }
}

const TimestampSchema = z
  .string()
  .datetime()
  .transform((value) => Date.parse(value));
const SessionHeaderSchema = z.object({
  type: z.literal('session'),
  version: z.union([z.literal(3), z.literal(4)]),
  id: z.string().min(1).max(4_096),
  timestamp: TimestampSchema,
  cwd: z.string(),
});
const RecordSchema = z
  .object({
    id: z.string().min(1).max(4_096),
    parentId: z.string().min(1).max(4_096).nullable(),
    type: z.string().min(1).max(128),
    timestamp: TimestampSchema,
  })
  .passthrough();

function recordText(record: Record<string, unknown>): string | null {
  const message = record['message'];
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return null;
  const content = (message as Record<string, unknown>)['content'];
  if (typeof content === 'string') return Buffer.byteLength(content, 'utf8') <= MAX_VISIBLE_TEXT_BYTES && content.length > 0 ? content : null;
  if (!Array.isArray(content) || content.length > 4_096) return null;
  const values: string[] = [];
  let bytes = 0;
  for (const item of content) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const part = item as Record<string, unknown>;
    if (part['type'] !== 'text' || typeof part['text'] !== 'string') continue;
    const next = Buffer.byteLength(part['text'], 'utf8') + (values.length === 0 ? 0 : 1);
    if (bytes + next > MAX_VISIBLE_TEXT_BYTES) return null;
    values.push(part['text']);
    bytes += next;
  }
  return values.length === 0 ? null : values.join('\n');
}

function role(record: Record<string, unknown>): 'user' | 'assistant' | null {
  const message = record['message'];
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return null;
  const value = (message as Record<string, unknown>)['role'];
  return value === 'user' || value === 'assistant' ? value : null;
}

function marker(record: Record<string, unknown>, transcriptSessionId: string): string | null {
  if (record['type'] !== 'custom' || record['customType'] !== BOOTSTRAP_MARKER || typeof record['parentId'] !== 'string') return null;
  const data = record['data'];
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const values = data as Record<string, unknown>;
  return values['sessionId'] === transcriptSessionId && typeof values['runId'] === 'string' && values['runId'].length > 0 && values['runId'].length <= 4_096
    ? values['runId']
    : null;
}

/** Parses OpenClaw 2026.9.9's unchanged v4 and retained v3 public marker/parent graphs without text matching. */
export function openClawTurnsFromJsonl(transcriptSessionId: string, raw: string, control: OpenClawHistoryReadControl): readonly OpenClawHistoryTurn[] {
  assertOpenClawHistoryLive(control);
  const records = raw.split(/\r?\n/u).filter((line) => line.length > 0);
  if (records.length === 0) throw new Error('OPENCLAW_JSONL_INVALID');
  if (records.length > MAX_JSONL_RECORDS) throw new Error('OPENCLAW_JSONL_RECORD_LIMIT');
  const byId = new Map<string, z.infer<typeof RecordSchema>>();
  for (let ordinal = 0; ordinal < records.length; ordinal += 1) {
    assertBatchLive(control, ordinal);
    const line = records[ordinal]!;
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      throw new Error('OPENCLAW_JSONL_INVALID');
    }
    if (ordinal === 0) {
      const header = SessionHeaderSchema.safeParse(value);
      if (!header.success || header.data.id !== transcriptSessionId) throw new Error('OPENCLAW_JSONL_INVALID');
      continue;
    }
    const parsed = RecordSchema.safeParse(value);
    if (parsed.success && parsed.data.type === 'session') throw new Error('OPENCLAW_JSONL_INVALID');
    if (!parsed.success || byId.has(parsed.data.id)) throw new Error('OPENCLAW_JSONL_INVALID');
    byId.set(parsed.data.id, parsed.data);
  }
  const turns: OpenClawHistoryTurn[] = [];
  const seenRuns = new Set<string>();
  const matchedMessages = new Set<string>();
  const lineageUsers = new Map<string, z.infer<typeof RecordSchema> | undefined>();
  let lineageSteps = 0;
  const nearestUser = (start: z.infer<typeof RecordSchema>): z.infer<typeof RecordSchema> | undefined => {
    if (lineageUsers.has(start.id)) return lineageUsers.get(start.id);
    const path: string[] = [];
    const lineage = new Set<string>();
    let cursor: z.infer<typeof RecordSchema> | undefined = start;
    let user: z.infer<typeof RecordSchema> | undefined;
    while (cursor !== undefined) {
      assertOpenClawHistoryLive(control);
      if (lineageUsers.has(cursor.id)) {
        user = lineageUsers.get(cursor.id);
        break;
      }
      if (lineage.has(cursor.id)) break;
      lineage.add(cursor.id);
      path.push(cursor.id);
      lineageSteps += 1;
      if (lineageSteps > byId.size) throw new Error('OPENCLAW_JSONL_LINEAGE_LIMIT');
      if (role(cursor) === 'user') {
        user = cursor;
        break;
      }
      cursor = typeof cursor.parentId === 'string' ? byId.get(cursor.parentId) : undefined;
    }
    for (const id of path) lineageUsers.set(id, user);
    return user;
  };
  let recordOrdinal = 0;
  for (const record of byId.values()) {
    assertBatchLive(control, recordOrdinal);
    recordOrdinal += 1;
    const runId = marker(record, transcriptSessionId);
    if (runId === null || seenRuns.has(runId)) continue;
    const assistant = typeof record.parentId === 'string' ? byId.get(record.parentId) : undefined;
    if (assistant === undefined || role(assistant) !== 'assistant') continue;
    const user = nearestUser(assistant);
    if (user === undefined) continue;
    seenRuns.add(runId);
    matchedMessages.add(user.id);
    matchedMessages.add(assistant.id);
    const userText = recordText(user);
    const assistantText = recordText(assistant);
    turns.push({
      turnId: `${runId}:user`,
      role: 'USER',
      nativeTurnId: runId,
      text: userText,
      occurredAtMs: user.timestamp,
      missingReason: userText === null ? 'OPENCLAW_JSONL_USER_VISIBLE_TEXT_UNAVAILABLE' : null,
    });
    turns.push({
      turnId: `${runId}:assistant`,
      role: 'ASSISTANT',
      nativeTurnId: runId,
      text: assistantText,
      occurredAtMs: assistant.timestamp,
      missingReason: assistantText === null ? 'OPENCLAW_JSONL_ASSISTANT_VISIBLE_TEXT_UNAVAILABLE' : null,
    });
  }
  // The parent chain, rather than timestamps, proves the order inside one
  // native turn. Preserve public JSONL order across independent turns because
  // there is no stronger cross-turn ordering identity in this surface.
  if ([...byId.values()].some((record) => role(record) !== null && !matchedMessages.has(record.id))) {
    throw new Error('OPENCLAW_JSONL_TURN_IDENTITY_UNAVAILABLE');
  }
  if (openClawPublicConfigPlatform()) assertOpenClawHistoryLive(control);
  return turns;
}
