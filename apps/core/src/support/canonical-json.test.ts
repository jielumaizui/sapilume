import { describe, expect, it } from 'vitest';
import { canonicalJson, canonicalJsonScj1, formatJson, parseCanonicalJsonScj1 } from './canonical-json.js';

describe('canonical JSON versions', () => {
  it('preserves normal settings formatting and bounds indentation without limiting depth', () => {
    const ordinary = { z: [1, { b: true, a: null }, [], {}], a: 'line\nquote"', empty: {} };
    expect(formatJson(ordinary)).toBe(JSON.stringify(ordinary, null, 2));
    const deep = `${'{"child":'.repeat(10_000)}1.5${'}'.repeat(10_000)}`;
    const formatted = formatJson(JSON.parse(deep));
    expect(canonicalJson(JSON.parse(formatted))).toBe(deep);
    expect(formatted.length - deep.length).toBeLessThan(5_000);
  });

  it.each([0, 100, 1_000, 10_000])('encodes deep legacy JSON without changing its bytes (depth %i)', (depth) => {
    const bytes = `${'{"child":'.repeat(depth)}1.5${'}'.repeat(depth)}`;
    expect(canonicalJson(JSON.parse(bytes))).toBe(bytes);
  });

  it('rejects ancestor cycles through the supplied error factory while allowing shared subobjects', () => {
    const failure = new Error('domain-invalid');
    const direct: { self?: unknown } = {};
    direct.self = direct;
    const indirect: unknown[] = [];
    indirect.push({ parent: indirect });
    for (const cyclic of [direct, indirect]) {
      expect(() => canonicalJson(cyclic, () => failure)).toThrow(failure);
    }
    const shared = { fraction: -0.25, zero: -0 };
    expect(canonicalJson([shared, shared])).toBe('[{"fraction":-0.25,"zero":0},{"fraction":-0.25,"zero":0}]');
    for (const invalid of [undefined, NaN, Infinity, -Infinity, 1n]) {
      expect(() => canonicalJson(invalid, () => failure)).toThrow(failure);
    }
  });

  it('preserves the legacy UTF-16 key ordering and number semantics byte-for-byte', () => {
    expect(canonicalJson({ '\uE000': 1, 𐀀: 2, fraction: 1.5 })).toBe('{"fraction":1.5,"𐀀":2,"":1}');
  });

  it('uses UTF-8 key order and only nonnegative safe integers for SCJ1', () => {
    expect(canonicalJsonScj1({ '\uE000': 1, 𐀀: 2, count: Number.MAX_SAFE_INTEGER })).toBe('{"count":9007199254740991,"":1,"𐀀":2}');
    expect(() => canonicalJsonScj1({ fraction: 1.5 })).toThrow('SCJ1 contains an unsafe integer');
    expect(() => canonicalJsonScj1({ negative: -1 })).toThrow('SCJ1 contains an unsafe integer');
  });

  it('parses root nonnegative safe integers and rejects every noncanonical numeric suffix', () => {
    for (const value of [0, 1, Number.MAX_SAFE_INTEGER]) {
      expect(parseCanonicalJsonScj1(String(value))).toBe(value);
    }
    expect(parseCanonicalJsonScj1('{"generation":1}')).toEqual({ generation: 1 });
    for (const invalid of ['1.0', '1e0', '-1', '01', '1x']) {
      expect(() => parseCanonicalJsonScj1(invalid)).toThrow();
    }
  });

  it('requires a strict canonical document, including duplicate-key and lexical rejection', () => {
    expect(parseCanonicalJsonScj1('{"a":[0,true,null]}')).toEqual({ a: [0, true, null] });
    expect(() => parseCanonicalJsonScj1('{"a":1,"a":2}')).toThrow('duplicate key');
    expect(() => parseCanonicalJsonScj1('{"a":1.0}')).toThrow('number is not a nonnegative safe integer');
    expect(() => parseCanonicalJsonScj1('{"a":"\\u0061"}')).toThrow('not canonical SCJ1');
  });

  it('rejects malformed UTF-8 and unpaired surrogates before accepting a value', () => {
    expect(() => parseCanonicalJsonScj1(Buffer.from([0xff]))).toThrow('valid UTF-8');
    expect(() => canonicalJsonScj1('\uD800')).toThrow('unpaired surrogate');
    expect(() => parseCanonicalJsonScj1('"\\uD800"')).toThrow('unpaired surrogate');
  });

  it('preserves every ASCII key and rejects lone surrogates after an ASCII prefix', () => {
    const keys = Array.from({ length: 128 }, (_, code) => `prefix${String.fromCharCode(code)}`);
    const input = Object.fromEntries([...keys].reverse().map((key) => [key, 1]));
    const expected = `{${keys.map((key) => `${JSON.stringify(key)}:1`).join(',')}}`;
    expect(canonicalJsonScj1(input)).toBe(expected);
    expect(parseCanonicalJsonScj1(expected)).toEqual(input);
    const failure = new Error('invalid-key');
    for (const key of ['prefix\uD800', 'prefix\uDC00', 'prefix\uD800x', '\uDC00prefix']) {
      expect(() => canonicalJsonScj1({ [key]: 1 }, () => failure)).toThrow(failure);
    }
    const mixed = { z: 1, prefix𐀀: 2, 'prefix\uE000': 3, prefixé: 4 };
    expect(canonicalJsonScj1(mixed)).toBe('{"prefixé":4,"prefix":3,"prefix𐀀":2,"z":1}');
  });

  it('bounds nesting, rejects cycles, and permits an explicit protocol-local parser bound', () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => canonicalJsonScj1(cyclic)).toThrow('cycle');
    expect(() => parseCanonicalJsonScj1(`${'['.repeat(257)}0${']'.repeat(257)}`)).toThrow('nesting');
    expect(
      parseCanonicalJsonScj1(Buffer.from(`{"payload":"${'x'.repeat(1024 * 1024 + 1)}"}`), undefined, {
        maximumBytes: 16 * 1024 * 1024,
      }),
    ).toMatchObject({ payload: expect.any(String) });
  });
});
