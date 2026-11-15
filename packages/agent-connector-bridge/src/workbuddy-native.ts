import type { AgentConnectorNativeEvent } from '@sapilume/contracts/agent-connector-contract';
import { scanJsonObject } from './deferred-json.js';

/** WorkBuddy's native wire/transcript codec. No IO, permission state or database. */
export const WORKBUDDY_INSTALLATION_ID_FILENAME = 'sapilume-installation-id';
export const WORKBUDDY_INSTALLATION_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
export const WORKBUDDY_TRANSCRIPT_MAX_BYTES = 64 * 1024 * 1024;
export const WORKBUDDY_HOOK_EVENTS = ['UserPromptSubmit', 'Stop', 'FinalStop', 'StopFailure', 'SubagentStart', 'SubagentStop'] as const;

export class WorkBuddyProtocolError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'WorkBuddyProtocolError';
  }
}

export function nativeRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new WorkBuddyProtocolError('WORKBUDDY_OBJECT_REQUIRED');
  return value as Record<string, unknown>;
}

export function nativeString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > 4096 || value.includes('\0')) {
    throw new WorkBuddyProtocolError('WORKBUDDY_IDENTITY_INVALID');
  }
  return value;
}

export interface WorkBuddyHook {
  readonly event: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly transcriptPath: string;
  readonly cwd: string;
  readonly internal: boolean;
  readonly child: boolean;
  readonly agentId?: string | null;
  readonly finalReason: string | null;
  readonly readTask: () => string;
}

/** Version is evidence metadata, never an exact-version allowlist or upper bound. */
export function parseWorkBuddyHook(bytes: Uint8Array): WorkBuddyHook {
  if (bytes.byteLength > 1024 * 1024) throw new WorkBuddyProtocolError('WORKBUDDY_HOOK_TOO_LARGE');
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const fields = scanJsonObject(raw, () => {
    throw new WorkBuddyProtocolError('WORKBUDDY_HOOK_JSON_INVALID');
  });
  const read = (key: string): unknown => {
    const field = fields.get(key);
    return field === undefined ? undefined : JSON.parse(raw.slice(field.start, field.end));
  };
  const event = nativeString(read('hook_event_name'));
  if (!WORKBUDDY_HOOK_EVENTS.some((known) => known === event)) throw new WorkBuddyProtocolError('WORKBUDDY_EVENT_UNSUPPORTED');
  if (event === 'UserPromptSubmit' && typeof read('is_internal_continuation') !== 'boolean') {
    throw new WorkBuddyProtocolError('WORKBUDDY_CONTINUATION_FLAG_INVALID');
  }
  return {
    event,
    sessionId: nativeString(read('session_id')),
    turnId: nativeString(read('generation_id')),
    transcriptPath: nativeString(read('transcript_path')),
    cwd: nativeString(read('cwd')),
    internal: read('is_internal_continuation') === true,
    child: read('agent_id') !== undefined,
    agentId: read('agent_id') === undefined ? null : nativeString(read('agent_id')),
    finalReason: read('final_stop_reason') === undefined ? null : nativeString(read('final_stop_reason')),
    readTask: () => {
      const prompt = read('prompt');
      if (typeof prompt !== 'string') throw new WorkBuddyProtocolError('WORKBUDDY_PROMPT_INVALID');
      return prompt;
    },
  };
}

export interface WorkBuddyNativeMessage {
  readonly id: string;
  readonly nativeEvent?: AgentConnectorNativeEvent | null;
  readonly turnId: string;
  readonly role: 'USER' | 'ASSISTANT';
  readonly text: string | null;
  readonly missingReason: string | null;
  readonly occurredAtMs: number | null;
  readonly terminal: boolean;
}

export interface WorkBuddyNativeRange {
  readonly turnId: string;
  readonly messages: readonly WorkBuddyNativeMessage[];
  readonly active: boolean;
  readonly missingReason: string | null;
}

function textBlocks(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value) || value.length === 0) return null;
  const text: string[] = [];
  for (const block of value) {
    const item = nativeRecord(block);
    // An unknown/non-text block must not be silently reported as full fidelity.
    if (!['text', 'input_text', 'output_text'].includes(String(item['type'])) || typeof item['text'] !== 'string') return null;
    text.push(item['text']);
  }
  return text.join('');
}

function userText(value: unknown): string | null {
  const text = textBlocks(value);
  if (text === null) return null;
  const start = text.indexOf('<user_query>');
  const end = text.lastIndexOf('</user_query>');
  // Reject ambiguous framing, including literal nested envelope delimiters.
  if (start < 0 || end < start || text.indexOf('<user_query>', start + 1) !== -1 || text.indexOf('</user_query>') !== end) return null;
  if (text.slice(end + '</user_query>'.length).trim() !== '') return null;
  return text.slice(start + '<user_query>'.length, end);
}

/**
 * Select native request IDs and parent chains, never positions, times or prompt hashes.
 * Compaction/internal user-role records only contribute graph edges, never USER evidence.
 */
export function parseWorkBuddyTranscript(bytes: Uint8Array, sessionId: string, parentSessionId: string | null = null): readonly WorkBuddyNativeRange[] {
  if (bytes.byteLength > WORKBUDDY_TRANSCRIPT_MAX_BYTES) throw new WorkBuddyProtocolError('WORKBUDDY_TRANSCRIPT_TOO_LARGE');
  const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (body.length !== 0 && !body.endsWith('\n')) throw new WorkBuddyProtocolError('WORKBUDDY_TRANSCRIPT_NOT_SETTLED');
  const nodes = new Map<string, { parent: string | null; raw: string }>();
  const messages = new Map<string, WorkBuddyNativeMessage[]>();
  let head: string | null = null;
  const roots = new Map<string, string>();
  for (const line of body.split('\n')) {
    if (line.length === 0) continue;
    const row = nativeRecord(JSON.parse(line));
    if (row['sessionId'] !== undefined && row['sessionId'] !== sessionId) throw new WorkBuddyProtocolError('WORKBUDDY_SESSION_MISMATCH');
    if (row['id'] === undefined) continue;
    const id = nativeString(row['id']);
    const parentValue = row['parentId'] ?? row['logicalParentId'];
    const parent = parentValue === undefined || parentValue === null ? null : nativeString(parentValue);
    const old = nodes.get(id);
    if (old !== undefined) {
      if (old.raw !== line) throw new WorkBuddyProtocolError('WORKBUDDY_DUPLICATE_ID_CONFLICT');
      continue;
    }
    nodes.set(id, { parent, raw: line });
    // Metadata snapshots do not advance the conversation head.
    if (['message', 'reasoning', 'function_call', 'function_call_result'].includes(String(row['type']))) head = id;
    if (row['type'] !== 'message') continue;
    const provider = nativeRecord(row['providerData']);
    if (['isSummary', 'isCompacted', 'isCompactInternal', 'isMeta', 'skipRun'].some((key) => provider[key] === true)) continue;
    if (row['role'] !== 'user' && row['role'] !== 'assistant') continue;
    if (row['role'] === 'user' && parentSessionId === null && provider['startsNewUserRequest'] !== true)
      throw new WorkBuddyProtocolError('WORKBUDDY_USER_PROVENANCE_UNKNOWN');
    const turnId = nativeString(provider['conversationRequestId']);
    if (row['role'] === 'user' && parentSessionId !== null) {
      const root = nativeString(provider['rootRequestId']);
      if (roots.has(turnId) && roots.get(turnId) !== root) throw new WorkBuddyProtocolError('WORKBUDDY_CHILD_ROOT_CONFLICT');
      roots.set(turnId, root);
    }
    const role = row['role'] === 'user' && parentSessionId === null ? 'USER' : 'ASSISTANT';
    const parentTurnId = parentSessionId === null ? null : roots.get(turnId);
    if (parentTurnId === undefined) throw new WorkBuddyProtocolError('WORKBUDDY_CHILD_ROOT_MISSING');
    const text = role === 'USER' ? userText(row['content']) : textBlocks(row['content']);
    const values = messages.get(turnId) ?? [];
    values.push({
      id,
      nativeEvent:
        role === 'USER'
          ? null
          : { messageId: id, sessionId, turnId, parentSessionId, parentTurnId, role: row['role'] === 'user' ? 'DELEGATED_INPUT' : 'ASSISTANT' },
      turnId,
      role,
      text,
      missingReason: text === null ? 'WORKBUDDY_ORIGINAL_TEXT_UNAVAILABLE' : row['status'] === 'incomplete' ? 'WORKBUDDY_OUTPUT_INCOMPLETE' : null,
      occurredAtMs: typeof row['timestamp'] === 'number' && Number.isSafeInteger(row['timestamp']) && row['timestamp'] >= 0 ? row['timestamp'] : null,
      terminal: role === 'ASSISTANT' && row['status'] === 'completed',
    });
    messages.set(turnId, values);
  }
  const active = new Set<string>();
  let cursor = head;
  let gap = false;
  while (cursor !== null) {
    if (active.has(cursor)) throw new WorkBuddyProtocolError('WORKBUDDY_PARENT_CYCLE');
    active.add(cursor);
    const node = nodes.get(cursor);
    if (node === undefined) {
      gap = true;
      break;
    }
    cursor = node.parent;
  }
  return [...messages].map(([turnId, values]) => ({
    turnId,
    messages: values,
    active: values.some((message) => active.has(message.id)),
    missingReason: gap
      ? 'WORKBUDDY_PARENT_RANGE_MISSING'
      : values.some((message) => active.has(message.id)) && values.some((message) => !active.has(message.id))
        ? 'WORKBUDDY_TURN_BRANCH_AMBIGUOUS'
        : values.some((message) => message.role === 'USER' || message.nativeEvent?.role === 'DELEGATED_INPUT')
          ? null
          : 'WORKBUDDY_USER_RANGE_MISSING',
  }));
}
