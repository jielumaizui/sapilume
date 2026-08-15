/** Fixed-key-order canonical JSON shared by every persisted manifest/digest owner. */
export function canonicalJson(
  value: unknown,
  invalid: (detail: string) => Error = (detail) => new TypeError(detail),
): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid('canonical JSON contains a non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry, invalid)).join(',')}]`;
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key], invalid)}`)
      .join(',')}}`;
  }
  throw invalid('canonical JSON contains an unsupported value');
}
