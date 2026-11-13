export interface JsonField {
  readonly start: number;
  readonly end: number;
}

/** Syntax scan without decoding value tokens. One owner for permission-gated native Hooks. */
export function scanJsonObject(raw: string, invalid: (detail: string) => never): ReadonlyMap<string, JsonField> {
  const MAX_JSON_DEPTH = 64;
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

  function fields(): ReadonlyMap<string, JsonField> {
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

  return fields();
}
