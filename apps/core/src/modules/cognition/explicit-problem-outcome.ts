export function explicitProblemOutcome(text: string): 'SATISFIED' | 'UNSATISFIED' | 'UNKNOWN' {
  const normalized = text.trim().toLocaleLowerCase();
  if (/^(?:问题)?(?:没|没有|未)解决[。.!！]?$/u.test(normalized) || /^(?:not solved|unsatisfied)[.!]?$/u.test(normalized)) return 'UNSATISFIED';
  if (/^(?:问题)?(?:已|已经)?解决(?:了)?[。.!！]?$/u.test(normalized) || /^(?:solved|satisfied)[.!]?$/u.test(normalized)) return 'SATISFIED';
  return 'UNKNOWN';
}
