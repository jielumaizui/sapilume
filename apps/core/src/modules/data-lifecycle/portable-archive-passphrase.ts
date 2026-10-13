/**
 * Browser-safe SAPPA01 passphrase admission.  Encryption still validates the
 * same predicate before deriving keys; this module lets the loopback schema
 * share that one rule without importing Node crypto into the Control Center.
 */
export function isPortableArchivePassphrase(value: unknown): value is string {
  if (typeof value !== 'string' || value.includes('\0')) return false;
  const normalized = value.normalize('NFC');
  let scalarCount = 0;
  let utf8Bytes = 0;
  for (let index = 0; index < normalized.length; index += 1) {
    const codeUnit = normalized.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = normalized.charCodeAt(index + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
      utf8Bytes += 4;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    } else if (codeUnit < 0x80) {
      utf8Bytes += 1;
    } else if (codeUnit < 0x800) {
      utf8Bytes += 2;
    } else {
      utf8Bytes += 3;
    }
    scalarCount += 1;
    if (utf8Bytes > 1024) return false;
  }
  return scalarCount >= 12;
}
