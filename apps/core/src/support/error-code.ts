export function supportErrorCode(error: unknown): string {
  const candidate = error instanceof Error ? error.name : 'UnknownError';
  return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(candidate) ? candidate : 'UnknownError';
}
