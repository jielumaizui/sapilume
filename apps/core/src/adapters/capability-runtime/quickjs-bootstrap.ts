/** This closure is evaluated only inside QuickJS, before the generated source. */
export function pureJsonGuestBootstrap(
  inputJson: string,
  referenceTime: number,
  seed: number,
  outputLimitBytes: number,
): Readonly<{ run: () => string; classify: (error: unknown) => string }> {
  const ownKeys = Reflect.ownKeys;
  const descriptor = Object.getOwnPropertyDescriptor;
  const prototype = Object.getPrototypeOf;
  const freeze = Object.freeze;
  const define = Object.defineProperty;
  const isArray = Array.isArray;
  const finite = Number.isFinite;
  const safeInteger = Number.isSafeInteger;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const text = String;
  const objectPrototype = Object.prototype;
  const arrayPrototype = Array.prototype;
  const NativeDate = Date;
  const NativeSet = Set;
  const guestGlobal = globalThis;
  const input = parse(inputJson) as unknown;
  let randomState = seed || 0x9e3779b9;

  function FixedDate(this: unknown, ...args: unknown[]): unknown {
    if (new.target === undefined) return new NativeDate(referenceTime).toString();
    if (args.length === 0) return new NativeDate(referenceTime);
    // Reflect.construct uses only guest values and never exposes NativeDate itself.
    return construct(NativeDate, args);
  }
  const construct = Reflect.construct;
  define(FixedDate, 'prototype', { value: NativeDate.prototype, writable: false });
  define(NativeDate.prototype, 'constructor', { value: FixedDate, writable: false, configurable: false });
  define(FixedDate, 'now', { value: freeze(() => referenceTime) });
  define(FixedDate, 'parse', { value: NativeDate.parse });
  define(FixedDate, 'UTC', { value: NativeDate.UTC });
  define(globalThis, 'Date', { value: freeze(FixedDate), writable: false, configurable: false });
  define(Math, 'random', {
    value: freeze(() => {
      randomState ^= randomState << 13;
      randomState ^= randomState >>> 17;
      randomState ^= randomState << 5;
      return (randomState >>> 0) / 0x1_0000_0000;
    }),
    writable: false,
    configurable: false,
  });
  // Seal both the captured functions and the prototypes they depend on.
  for (const value of [
    ownKeys,
    descriptor,
    prototype,
    freeze,
    define,
    isArray,
    finite,
    stringify,
    parse,
    text,
    construct,
    Object,
    Array,
    Number,
    String,
    Reflect,
    Math,
    JSON,
    NativeSet,
    safeInteger,
    objectPrototype,
    arrayPrototype,
    NativeDate.prototype,
    String.prototype,
    Number.prototype,
    Function.prototype,
    Set.prototype,
  ])
    freeze(value);

  function serialize(value: unknown): string {
    type Item = { kind: 'VALUE'; value: unknown; depth: number } | { kind: 'TEXT'; text: string } | { kind: 'LEAVE'; value: object };
    const stack: Item[] = [{ kind: 'VALUE', value, depth: 0 }];
    const ancestors = new NativeSet<object>();
    const parts: string[] = [];
    let units = 0;
    while (stack.length > 0) {
      const item = stack.pop()!;
      if (item.kind === 'LEAVE') {
        ancestors.delete(item.value);
        continue;
      }
      let fragment: string;
      if (item.kind === 'TEXT') fragment = item.text;
      else {
        if (item.depth > 32) throw 'INVALID_OUTPUT';
        const current = item.value;
        if (current === null) fragment = 'null';
        else if (typeof current === 'string' || typeof current === 'boolean') fragment = stringify(current);
        else if (typeof current === 'number' && finite(current)) fragment = text(current);
        else if (typeof current === 'object') {
          if (ancestors.has(current)) throw 'INVALID_OUTPUT';
          const array = isArray(current);
          const proto = prototype(current);
          if (array ? proto !== arrayPrototype : proto !== objectPrototype && proto !== null) throw 'INVALID_OUTPUT';
          const keys = ownKeys(current);
          if (keys.some((key) => typeof key !== 'string')) throw 'INVALID_OUTPUT';
          const lengthDescriptor = array ? descriptor(current, 'length') : undefined;
          const count: number = array ? lengthDescriptor?.value : keys.length;
          if (!safeInteger(count) || count < 0 || count > (array ? 10_000 : 1024)) throw 'INVALID_OUTPUT';
          if (array && keys.length !== count + 1) throw 'INVALID_OUTPUT';
          ancestors.add(current);
          stack.push({ kind: 'LEAVE', value: current });
          stack.push({ kind: 'TEXT', text: array ? ']' : '}' });
          for (let index = count - 1; index >= 0; index -= 1) {
            const key = array ? text(index) : (keys[index] as string);
            const property = descriptor(current, key);
            if (property === undefined || !('value' in property) || !property.enumerable) throw 'INVALID_OUTPUT';
            stack.push({ kind: 'VALUE', value: property.value as unknown, depth: item.depth + 1 });
            if (!array) stack.push({ kind: 'TEXT', text: `${stringify(key)}:` });
            if (index > 0) stack.push({ kind: 'TEXT', text: ',' });
          }
          fragment = array ? '[' : '{';
        } else throw 'INVALID_OUTPUT';
      }
      units += fragment.length;
      if (units > outputLimitBytes) throw 'INVALID_OUTPUT';
      parts.push(fragment);
    }
    return parts.join('');
  }

  const classify = freeze((error: unknown): string => {
    if (error === 'INVALID_OUTPUT') return 'INVALID_OUTPUT';
    const message = error !== null && typeof error === 'object' ? (descriptor(error, 'message')?.value as unknown) : null;
    if (typeof message === 'string' && message.includes('out of memory')) return 'OUT_OF_MEMORY';
    if (typeof message === 'string' && message.includes('stack overflow')) return 'STACK_OVERFLOW';
    return 'PROGRAM_ERROR';
  });
  const run = freeze(() => {
    try {
      const transform = descriptor(guestGlobal, 'transform');
      if (transform === undefined || !('value' in transform) || typeof transform.value !== 'function') return '{"code":"INVALID_PROGRAM"}';
      const outputJson = serialize(transform.value(input));
      return stringify({ outputJson });
    } catch (error: unknown) {
      return stringify({ code: classify(error) });
    }
  });
  return freeze({ run, classify });
}
