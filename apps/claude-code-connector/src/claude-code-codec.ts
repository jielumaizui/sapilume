import { scanJsonObject, type JsonField } from '@sapilume/agent-connector-bridge/deferred-json';

export class ClaudeCodePayloadInvalid extends Error {
  readonly code = 'CLAUDE_CODE_PAYLOAD_INVALID';

  constructor(detail: string) {
    super(`Claude Code Hook payload is invalid: ${detail}`);
  }
}

export type ClaudeCodeHookMetadata =
  | { readonly kind: 'SESSION_STARTED'; readonly sessionId: string; readonly source: string | null }
  | {
      readonly kind: 'USER_PROMPT_SUBMITTED';
      readonly sessionId: string;
      readonly promptId: string;
      readonly cwd: string | null;
    }
  | {
      readonly kind: 'ASSISTANT_STOP_OBSERVED';
      readonly sessionId: string;
      readonly promptId: string;
      readonly cwd: string | null;
      readonly stopHookActive: boolean;
    }
  | { readonly kind: 'SESSION_ENDED'; readonly sessionId: string; readonly reason: string };

export type DeferredClaudeCodeUserPrompt = Extract<ClaudeCodeHookMetadata, { kind: 'USER_PROMPT_SUBMITTED' }> & {
  readonly readPrompt: () => string;
};

export type DeferredClaudeCodeStop = Extract<ClaudeCodeHookMetadata, { kind: 'ASSISTANT_STOP_OBSERVED' }> & {
  readonly readAssistantMessage: () => string;
};

function invalid(detail: string): never {
  throw new ClaudeCodePayloadInvalid(detail);
}

function objectFields(raw: string): ReadonlyMap<string, JsonField> {
  return scanJsonObject(raw, invalid);
}

function requiredString(raw: string, fields: ReadonlyMap<string, JsonField>, name: string): string {
  const field = fields.get(name);
  if (field === undefined) return invalid(`missing ${name}`);
  if (raw[field.start] !== '"') return invalid(`${name} must be a string`);
  try {
    const value = JSON.parse(raw.slice(field.start, field.end));
    if (typeof value !== 'string' || value.length === 0) return invalid(`${name} must be a non-empty string`);
    return value;
  } catch {
    return invalid(`${name} is not a valid string`);
  }
}

function optionalString(raw: string, fields: ReadonlyMap<string, JsonField>, name: string): string | null {
  const field = fields.get(name);
  return field === undefined ? null : requiredString(raw, fields, name);
}

function requiredBoolean(raw: string, fields: ReadonlyMap<string, JsonField>, name: string): boolean {
  const field = fields.get(name);
  if (field === undefined) return invalid(`missing ${name}`);
  const value = raw.slice(field.start, field.end);
  if (value === 'true') return true;
  if (value === 'false') return false;
  return invalid(`${name} must be a boolean`);
}

function promptId(raw: string, fields: ReadonlyMap<string, JsonField>): string {
  const id = requiredString(raw, fields, 'prompt_id');
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id)) return invalid('prompt_id must be a UUID');
  return id;
}

/** Parses only routing fields; the prompt token is skipped, never decoded. */
export function parseClaudeCodeHookMetadata(raw: string): ClaudeCodeHookMetadata {
  const fields = objectFields(raw);
  const event = requiredString(raw, fields, 'hook_event_name');
  const sessionId = requiredString(raw, fields, 'session_id');
  if (event === 'SessionStart') {
    return { kind: 'SESSION_STARTED', sessionId, source: optionalString(raw, fields, 'source') };
  }
  if (event === 'SessionEnd') {
    return {
      kind: 'SESSION_ENDED',
      sessionId,
      reason: optionalString(raw, fields, 'reason') ?? 'claude_code_session_end',
    };
  }
  if (event === 'UserPromptSubmit') {
    return {
      kind: 'USER_PROMPT_SUBMITTED',
      sessionId,
      promptId: promptId(raw, fields),
      cwd: optionalString(raw, fields, 'cwd'),
    };
  }
  if (event === 'Stop') {
    return {
      kind: 'ASSISTANT_STOP_OBSERVED',
      sessionId,
      promptId: promptId(raw, fields),
      cwd: optionalString(raw, fields, 'cwd'),
      stopHookActive: requiredBoolean(raw, fields, 'stop_hook_active'),
    };
  }
  return invalid('unsupported hook event');
}

export function deferClaudeCodeStop(raw: string, event: Extract<ClaudeCodeHookMetadata, { kind: 'ASSISTANT_STOP_OBSERVED' }>): DeferredClaudeCodeStop {
  return {
    ...event,
    readAssistantMessage: () => requiredString(raw, objectFields(raw), 'last_assistant_message'),
  };
}

export function deferClaudeCodeUserPrompt(
  raw: string,
  event: Extract<ClaudeCodeHookMetadata, { kind: 'USER_PROMPT_SUBMITTED' }>,
): DeferredClaudeCodeUserPrompt {
  return {
    ...event,
    readPrompt: () => requiredString(raw, objectFields(raw), 'prompt'),
  };
}
