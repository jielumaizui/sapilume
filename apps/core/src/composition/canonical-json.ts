/**
 * Fixed-key-order canonical JSON (JCS-style): the one persisted manifest
 * encoding shared by the backup archive and the human-readable export. Each
 * publisher maps malformed values to its own typed error family.
 */
export function canonicalJson(value: unknown, invalid: (detail: string) => Error): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid('manifest contains a non-finite number');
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
  throw invalid('manifest contains an unsupported value');
}
