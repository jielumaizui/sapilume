const MAX_JSON_DEPTH = 64;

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

interface JsonField {
  readonly start: number;
  readonly end: number;
}

function invalid(detail: string): never {
  throw new ClaudeCodePayloadInvalid(detail);
}

function whitespace(raw: string, position: number): number {
  while (position < raw.length && /[\t\n\r ]/u.test(raw[position]!)) position += 1;
  return position;
}

function stringEnd(raw: string, start: number): number {
  if (raw[start] !== '"') return invalid('expected JSON string');
  for (let position = start + 1; position < raw.length; position += 1) {
    const character = raw[position]!;
    if (character === '"') return position + 1;
    if (character.charCodeAt(0) < 0x20) return invalid('control character in JSON string');
    if (character !== '\\') continue;
    position += 1;
    const escaped = raw[position];
    if (escaped === undefined) return invalid('unterminated JSON escape');
    if (escaped === 'u') {
      const hex = raw.slice(position + 1, position + 5);
      if (!/^[0-9a-f]{4}$/iu.test(hex)) return invalid('invalid JSON unicode escape');
      position += 4;
    } else if (!'"\\/bfnrt'.includes(escaped)) {
      return invalid('invalid JSON escape');
    }
  }
  return invalid('unterminated JSON string');
}

function valueEnd(raw: string, initial: number, depth: number): number {
  if (depth > MAX_JSON_DEPTH) return invalid('JSON nesting limit exceeded');
  const start = whitespace(raw, initial);
  const character = raw[start];
  if (character === '"') return stringEnd(raw, start);
  if (character === '{') {
    let position = whitespace(raw, start + 1);
    if (raw[position] === '}') return position + 1;
    for (;;) {
      position = whitespace(raw, position);
      position = stringEnd(raw, position);
      position = whitespace(raw, position);
      if (raw[position] !== ':') return invalid('object key is missing its value separator');
      position = valueEnd(raw, position + 1, depth + 1);
      position = whitespace(raw, position);
      if (raw[position] === '}') return position + 1;
      if (raw[position] !== ',') return invalid('object fields must be comma separated');
      position += 1;
    }
  }
  if (character === '[') {
    let position = whitespace(raw, start + 1);
    if (raw[position] === ']') return position + 1;
    for (;;) {
      position = valueEnd(raw, position, depth + 1);
      position = whitespace(raw, position);
      if (raw[position] === ']') return position + 1;
      if (raw[position] !== ',') return invalid('array values must be comma separated');
      position += 1;
    }
  }
  for (const literal of ['true', 'false', 'null']) {
    if (raw.startsWith(literal, start)) return start + literal.length;
  }
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(raw.slice(start));
  if (number?.index === 0) return start + number[0].length;
  return invalid('invalid JSON value');
}

function objectFields(raw: string): ReadonlyMap<string, JsonField> {
  const fields = new Map<string, JsonField>();
  let position = whitespace(raw, 0);
  if (raw[position] !== '{') return invalid('root must be an object');
  position = whitespace(raw, position + 1);
  if (raw[position] === '}') {
    if (whitespace(raw, position + 1) !== raw.length) invalid('trailing JSON content');
    return fields;
  }
  for (;;) {
    position = whitespace(raw, position);
    const keyStart = position;
    const keyEnd = stringEnd(raw, keyStart);
    let key: unknown;
    try {
      key = JSON.parse(raw.slice(keyStart, keyEnd));
    } catch {
      return invalid('invalid object key');
    }
    if (typeof key !== 'string') return invalid('invalid object key');
    position = whitespace(raw, keyEnd);
    if (raw[position] !== ':') return invalid('object key is missing its value separator');
    const start = whitespace(raw, position + 1);
    const end = valueEnd(raw, start, 1);
    if (fields.has(key)) return invalid(`duplicate ${key} field`);
    fields.set(key, { start, end });
    position = whitespace(raw, end);
    if (raw[position] === '}') {
      if (whitespace(raw, position + 1) !== raw.length) invalid('trailing JSON content');
      return fields;
    }
    if (raw[position] !== ',') return invalid('object fields must be comma separated');
    position += 1;
  }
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
