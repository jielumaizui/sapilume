import { z } from 'zod';
import { HISTORY_EVENT_PAGE_MAX_BYTES, type ConversationHistoryEvent } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  NormalizedConversationHistoryReader,
  type NormalizedConversationHistorySession,
  type NormalizedConversationHistorySnapshot,
  type NormalizedConversationHistorySource,
  type NormalizedConversationHistoryTurn,
} from '../agent-connector/normalized-conversation-history-reader.js';

export const OPENCODE_HISTORY_READER_ID = 'opencode-session-export';
export const OPENCODE_HISTORY_READER_VERSION = 1_018_018;

const MAX_EXPORT_MESSAGES = 20_000;
const MAX_VISIBLE_MESSAGE_PARTS = 4_096;
const MAX_VISIBLE_TEXT_BYTES = HISTORY_EVENT_PAGE_MAX_BYTES - 8 * 1024;

export interface OpenCodeHistoryTurn extends NormalizedConversationHistoryTurn {
  readonly role: 'USER' | 'ASSISTANT';
  /** One user turn identifies both its prompt and its visible response. */
  readonly nativeTurnId: string;
  readonly text: string | null;
  readonly occurredAtMs: number | null;
}

export interface OpenCodeHistorySnapshot extends NormalizedConversationHistorySnapshot<OpenCodeHistoryTurn> {
  readonly source: 'SESSION_EXPORT';
}

export interface OpenCodeHistorySession extends NormalizedConversationHistorySession {}

export interface OpenCodeHistorySource extends NormalizedConversationHistorySource<OpenCodeHistorySession, OpenCodeHistoryTurn, OpenCodeHistorySnapshot> {}

function events(turn: OpenCodeHistoryTurn): readonly ConversationHistoryEvent[] {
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

/** Bounded reader for OpenCode's documented public session export. */
export class OpenCodeConversationHistoryReader extends NormalizedConversationHistoryReader<
  OpenCodeHistorySession,
  OpenCodeHistoryTurn,
  OpenCodeHistorySnapshot
> {
  constructor(source: OpenCodeHistorySource) {
    super(source, {
      readerId: OPENCODE_HISTORY_READER_ID,
      readerVersion: OPENCODE_HISTORY_READER_VERSION,
      errorPrefix: 'OPENCODE_HISTORY',
      rangeKey: (turn) => `message:${turn.turnId}`,
      events,
      unavailableMissingReason: () => 'OPENCODE_EXPORT_EVENT_UNAVAILABLE',
    });
  }
}

export const OpenCodeExportSchema = z
  .object({
    info: z.object({ id: z.string().min(1).max(1_024) }).passthrough(),
    messages: z
      .array(
        z
          .object({
            info: z
              .object({
                id: z.string().min(1).max(1_024),
                role: z.enum(['user', 'assistant']),
                parentID: z.string().min(1).max(1_024).optional(),
                time: z
                  .object({
                    created: z.number().int().nonnegative(),
                    completed: z.number().int().nonnegative().optional(),
                  })
                  .passthrough(),
              })
              .passthrough(),
            parts: z.array(z.object({ type: z.string().min(1) }).passthrough()).max(MAX_VISIBLE_MESSAGE_PARTS),
          })
          .passthrough(),
      )
      .max(MAX_EXPORT_MESSAGES),
  })
  .passthrough();

function visibleText(parts: readonly Record<string, unknown>[]): {
  readonly text: string | null;
  readonly missingReason: string | null;
} {
  const text: string[] = [];
  let byteLength = 0;
  let omittedNonText = false;
  for (const part of parts) {
    if (part['type'] !== 'text' || typeof part['text'] !== 'string') {
      omittedNonText = true;
      continue;
    }
    const separatorBytes = text.length === 0 ? 0 : 1;
    const partBytes = Buffer.byteLength(part['text'], 'utf8');
    if (partBytes > MAX_VISIBLE_TEXT_BYTES - byteLength - separatorBytes) {
      return { text: null, missingReason: 'OPENCODE_EXPORT_VISIBLE_TEXT_TOO_LARGE' };
    }
    text.push(part['text']);
    byteLength += separatorBytes + partBytes;
  }
  if (text.length === 0) return { text: null, missingReason: 'OPENCODE_EXPORT_VISIBLE_TEXT_UNAVAILABLE' };
  return {
    text: text.join('\n'),
    missingReason: omittedNonText ? 'OPENCODE_EXPORT_NON_TEXT_PART_OMITTED' : null,
  };
}

export function openCodeTurnsFromExport(nativeSessionId: string, raw: unknown): readonly OpenCodeHistoryTurn[] {
  const parsed = OpenCodeExportSchema.safeParse(raw);
  if (!parsed.success || parsed.data.info.id !== nativeSessionId) throw new Error('OPENCODE_EXPORT_INVALID');
  const ids = new Set<string>();
  const userMessageIds = new Set(parsed.data.messages.filter(({ info }) => info.role === 'user').map(({ info }) => info.id));
  const representedAssistantParents = new Set<string>();
  return parsed.data.messages.map(({ info, parts }) => {
    if (ids.has(info.id)) throw new Error('OPENCODE_EXPORT_DUPLICATE_MESSAGE_ID');
    ids.add(info.id);
    const visible = visibleText(parts);
    const nativeTurnId = info.role === 'user' ? info.id : (info.parentID ?? null);
    const parentAvailable = nativeTurnId !== null && userMessageIds.has(nativeTurnId);
    const duplicateAssistantParent = info.role === 'assistant' && nativeTurnId !== null && parentAvailable && representedAssistantParents.has(nativeTurnId);
    if (info.role === 'assistant' && nativeTurnId !== null && parentAvailable && !duplicateAssistantParent) {
      representedAssistantParents.add(nativeTurnId);
    }
    return {
      turnId: info.id,
      role: info.role === 'user' ? 'USER' : 'ASSISTANT',
      nativeTurnId: nativeTurnId ?? info.id,
      text: visible.text === null || (info.role === 'assistant' && (!parentAvailable || duplicateAssistantParent)) ? null : visible.text,
      occurredAtMs: info.role === 'assistant' ? (info.time.completed ?? info.time.created) : info.time.created,
      missingReason: duplicateAssistantParent
        ? 'OPENCODE_EXPORT_PARENT_DUPLICATE'
        : info.role === 'assistant' && !parentAvailable
          ? 'OPENCODE_EXPORT_PARENT_UNAVAILABLE'
          : visible.missingReason,
    };
  });
}
