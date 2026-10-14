/** Runtime admission is a stable version floor; artifact identity remains exact. */
export function isSupportedNodeVersion(version: unknown): version is string {
  if (typeof version !== 'string' || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(version)) return false;
  const parts = version.split('.').map(Number);
  return parts.every(Number.isSafeInteger) && (parts[0]! >= 26 || (parts[0] === 24 && parts[1]! >= 15));
}
