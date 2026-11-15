/** Code-unit key ordering for legacy canonical JSON contracts; SCJ1 has its own byte contract below. */
export function canonicalJson(value: unknown, invalid: (detail: string) => Error = (detail) => new TypeError(detail)): string {
  return serializeJson(value, invalid, false);
}

/** Keep ordinary settings readable, with compact deep subtrees instead of quadratic indentation. */
export function formatJson(value: unknown, invalid: (detail: string) => Error = (detail) => new TypeError(detail)): string {
  return serializeJson(value, invalid, true);
}

function serializeJson(value: unknown, invalid: (detail: string) => Error, formatted: boolean): string {
  const chunks: string[] = [];
  const ancestors = new Set<object>();
  const stack: Array<{ value: object; keys: string[] | null; length: number; index: number }> = [];
  let current = value;
  for (;;) {
    if (current === null || typeof current === 'boolean' || typeof current === 'string') {
      chunks.push(JSON.stringify(current));
    } else if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw invalid('canonical JSON contains a non-finite number');
      chunks.push(JSON.stringify(current));
    } else if (typeof current === 'object') {
      if (ancestors.has(current)) throw invalid('canonical JSON contains a cycle');
      const keys = Array.isArray(current) ? null : Object.keys(current);
      if (!formatted) keys?.sort();
      ancestors.add(current);
      stack.push({ value: current, keys, length: keys?.length ?? (current as unknown[]).length, index: 0 });
      chunks.push(keys === null ? '[' : '{');
    } else {
      throw invalid('canonical JSON contains an unsupported value');
    }

    let pending = false;
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const indent = formatted && stack.length <= 32;
      if (frame.index === frame.length) {
        if (indent && frame.length > 0) chunks.push('\n', '  '.repeat(stack.length - 1));
        chunks.push(frame.keys === null ? ']' : '}');
        ancestors.delete(frame.value);
        stack.pop();
        continue;
      }
      const index = frame.index++;
      if (index > 0) chunks.push(',');
      if (indent) chunks.push('\n', '  '.repeat(stack.length));
      if (frame.keys === null) {
        // Preserve legacy Array.map handling of holes, including inherited entries.
        if (!(index in frame.value)) {
          if (formatted) chunks.push('null');
          continue;
        }
        current = (frame.value as unknown[])[index];
      } else {
        const key = frame.keys[index]!;
        chunks.push(JSON.stringify(key), indent ? ': ' : ':');
        current = (frame.value as Record<string, unknown>)[key];
      }
      pending = true;
      break;
    }
    if (!pending) return chunks.join('');
  }
}

const SCJ1_MAX_BYTES = 1024 * 1024;
const SCJ1_MAX_DEPTH = 256;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

type Invalid = (detail: string) => Error;

function scj1Invalid(detail: string): Error {
  return new TypeError(`SCJ1 ${detail}`);
}

function assertUnicodeScalars(value: string, invalid: Invalid): void {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const following = value.charCodeAt(index + 1);
      if (Number.isNaN(following) || following < 0xdc00 || following > 0xdfff) {
        throw invalid('SCJ1 contains an unpaired surrogate');
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      throw invalid('SCJ1 contains an unpaired surrogate');
    }
  }
}

function compareUtf8Bytes(leftBytes: Uint8Array, rightBytes: Uint8Array): number {
  const shared = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < shared; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) return difference;
  }
  return leftBytes.length - rightBytes.length;
}

interface Scj1ObjectKey {
  readonly key: string;
  readonly ascii: boolean;
  utf8: Uint8Array | null;
}

function isAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

function compareScj1Keys(left: Scj1ObjectKey, right: Scj1ObjectKey): number {
  if (left.ascii && right.ascii) return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  left.utf8 ??= UTF8_ENCODER.encode(left.key);
  right.utf8 ??= UTF8_ENCODER.encode(right.key);
  return compareUtf8Bytes(left.utf8, right.utf8);
}

/**
 * Sapilume Canonical JSON v1 (SCJ1) for newly versioned, bounded formats.
 * It is intentionally separate from canonicalJson: legacy persisted bytes
 * retain their historical UTF-16 key order and finite-number behavior.
 */
export function canonicalJsonScj1(value: unknown, invalid: Invalid = scj1Invalid): string {
  return serializeScj1(value, invalid, new Set<object>(), 0);
}

function serializeScj1(value: unknown, invalid: Invalid, ancestors: Set<object>, depth: number): string {
  if (depth > SCJ1_MAX_DEPTH) throw invalid('SCJ1 exceeds the nesting bound');
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') {
    assertUnicodeScalars(value, invalid);
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw invalid('SCJ1 contains an unsafe integer');
    return String(value);
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw invalid('SCJ1 contains a cycle');
    ancestors.add(value);
    try {
      let json = '[';
      for (let index = 0; index < value.length; index += 1) {
        if (index > 0) json += ',';
        json += serializeScj1(value[index], invalid, ancestors, depth + 1);
      }
      return `${json}]`;
    } finally {
      ancestors.delete(value);
    }
  }
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if (ancestors.has(object)) throw invalid('SCJ1 contains a cycle');
    ancestors.add(object);
    try {
      const keys = Object.keys(object);
      let allAscii = true;
      let ordered = true;
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index]!;
        if (!isAscii(key)) {
          assertUnicodeScalars(key, invalid);
          allAscii = false;
        }
        if (index > 0 && keys[index - 1]! > key) ordered = false;
      }
      const sortedKeys = allAscii
        ? ordered
          ? keys
          : keys.sort()
        : keys
            .map((key) => ({ key, ascii: isAscii(key), utf8: null }))
            .sort(compareScj1Keys)
            .map(({ key }) => key);
      let json = '{';
      for (let index = 0; index < sortedKeys.length; index += 1) {
        const key = sortedKeys[index]!;
        if (index > 0) json += ',';
        json += `${JSON.stringify(key)}:${serializeScj1(object[key], invalid, ancestors, depth + 1)}`;
      }
      return `${json}}`;
    } finally {
      ancestors.delete(object);
    }
  }
  throw invalid('SCJ1 contains an unsupported value');
}

class Scj1Parser {
  private offset = 0;

  constructor(
    private readonly source: string,
    private readonly invalid: Invalid,
  ) {}

  parse(): unknown {
    const value = this.parseValue(0);
    if (this.offset !== this.source.length) throw this.invalid('SCJ1 contains trailing data');
    if (canonicalJsonScj1(value, this.invalid) !== this.source) throw this.invalid('SCJ1 is not canonical SCJ1');
    return value;
  }

  private parseValue(depth: number): unknown {
    if (depth > SCJ1_MAX_DEPTH) throw this.invalid('SCJ1 exceeds the nesting bound');
    const character = this.source[this.offset];
    if (character === '"') return this.parseString();
    if (character === '{') return this.parseObject(depth + 1);
    if (character === '[') return this.parseArray(depth + 1);
    if (character === 'n') return this.parseLiteral('null', null);
    if (character === 't') return this.parseLiteral('true', true);
    if (character === 'f') return this.parseLiteral('false', false);
    if (character !== undefined && /[0-9]/u.test(character)) return this.parseInteger();
    throw this.invalid('SCJ1 contains an invalid value');
  }

  private parseLiteral(literal: string, value: null | boolean): null | boolean {
    if (!this.source.startsWith(literal, this.offset)) throw this.invalid('SCJ1 contains an invalid literal');
    this.offset += literal.length;
    return value;
  }

  private parseString(): string {
    this.offset += 1;
    const parts: string[] = [];
    let plainStart = this.offset;
    while (this.offset < this.source.length) {
      const character = this.source[this.offset] as string;
      this.offset += 1;
      if (character === '"') {
        parts.push(this.source.slice(plainStart, this.offset - 1));
        const value = parts.join('');
        assertUnicodeScalars(value, this.invalid);
        return value;
      }
      if (character === '\\') {
        parts.push(this.source.slice(plainStart, this.offset - 1), this.parseEscape());
        plainStart = this.offset;
        continue;
      }
      if (character.charCodeAt(0) <= 0x1f) throw this.invalid('SCJ1 string contains an unescaped control character');
    }
    throw this.invalid('SCJ1 contains an unterminated string');
  }

  private parseEscape(): string {
    const escape = this.source[this.offset];
    this.offset += 1;
    if (escape === '"' || escape === '\\' || escape === '/') return escape;
    if (escape === 'b') return '\b';
    if (escape === 'f') return '\f';
    if (escape === 'n') return '\n';
    if (escape === 'r') return '\r';
    if (escape === 't') return '\t';
    if (escape !== 'u') throw this.invalid('SCJ1 string contains an invalid escape');
    const first = this.parseHexCodeUnit();
    if (first >= 0xdc00 && first <= 0xdfff) throw this.invalid('SCJ1 contains an unpaired surrogate');
    if (first < 0xd800 || first > 0xdbff) return String.fromCharCode(first);
    if (this.source.slice(this.offset, this.offset + 2) !== '\\u') throw this.invalid('SCJ1 contains an unpaired surrogate');
    this.offset += 2;
    const second = this.parseHexCodeUnit();
    if (second < 0xdc00 || second > 0xdfff) throw this.invalid('SCJ1 contains an unpaired surrogate');
    return String.fromCharCode(first, second);
  }

  private parseHexCodeUnit(): number {
    const encoded = this.source.slice(this.offset, this.offset + 4);
    if (!/^[0-9a-fA-F]{4}$/u.test(encoded)) throw this.invalid('SCJ1 string contains an invalid Unicode escape');
    this.offset += 4;
    return Number.parseInt(encoded, 16);
  }

  private parseInteger(): number {
    const start = this.offset;
    if (this.source[this.offset] === '0') {
      this.offset += 1;
      if (/[0-9]/u.test(this.source[this.offset] ?? '')) throw this.invalid('SCJ1 number is not a nonnegative safe integer');
    } else {
      while (/[0-9]/u.test(this.source[this.offset] ?? '')) this.offset += 1;
    }
    const suffix = this.source[this.offset];
    if (suffix !== undefined && '.eE+-'.includes(suffix)) {
      throw this.invalid('SCJ1 number is not a nonnegative safe integer');
    }
    const value = Number(this.source.slice(start, this.offset));
    if (!Number.isSafeInteger(value) || value < 0) throw this.invalid('SCJ1 number is not a nonnegative safe integer');
    return value;
  }

  private parseArray(depth: number): unknown[] {
    this.offset += 1;
    if (this.source[this.offset] === ']') {
      this.offset += 1;
      return [];
    }
    const values: unknown[] = [this.parseValue(depth)];
    while (this.source[this.offset] === ',') {
      this.offset += 1;
      values.push(this.parseValue(depth));
    }
    if (this.source[this.offset] !== ']') throw this.invalid('SCJ1 array is malformed');
    this.offset += 1;
    return values;
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.offset += 1;
    const object: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const keys = new Set<string>();
    if (this.source[this.offset] === '}') {
      this.offset += 1;
      return object;
    }
    for (;;) {
      if (this.source[this.offset] !== '"') throw this.invalid('SCJ1 object key is malformed');
      const key = this.parseString();
      if (keys.has(key)) throw this.invalid('SCJ1 object contains a duplicate key');
      keys.add(key);
      if (this.source[this.offset] !== ':') throw this.invalid('SCJ1 object is missing a colon');
      this.offset += 1;
      object[key] = this.parseValue(depth);
      if (this.source[this.offset] === '}') {
        this.offset += 1;
        return object;
      }
      if (this.source[this.offset] !== ',') throw this.invalid('SCJ1 object is malformed');
      this.offset += 1;
    }
  }
}

/** Parses strict SCJ1 bytes within the requested bound (one MiB by default), rejecting noncanonical text. */
export function parseCanonicalJsonScj1(
  input: string | Uint8Array,
  invalid: Invalid = scj1Invalid,
  options: { readonly maximumBytes?: number | undefined } = {},
): unknown {
  if (typeof input === 'string') assertUnicodeScalars(input, invalid);
  const bytes = typeof input === 'string' ? UTF8_ENCODER.encode(input) : new Uint8Array(input);
  const maximumBytes = options.maximumBytes ?? SCJ1_MAX_BYTES;
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 16 * 1024 * 1024) {
    throw invalid('SCJ1 parser bound is invalid');
  }
  if (bytes.length > maximumBytes) throw invalid('SCJ1 input exceeds its parser bound');
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw invalid('SCJ1 input has a UTF-8 BOM');
  let source: string;
  try {
    source = UTF8_DECODER.decode(bytes);
  } catch {
    throw invalid('SCJ1 input is not valid UTF-8');
  }
  assertUnicodeScalars(source, invalid);
  if (source.length === 0) throw invalid('SCJ1 input is empty');
  return new Scj1Parser(source, invalid).parse();
}
