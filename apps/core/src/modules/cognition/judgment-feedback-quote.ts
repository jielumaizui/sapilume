/** Normalized matching retains the exact UTF-16 interval in the immutable USER text. */
export function judgmentFeedbackText(text: string): { text: string; starts: readonly number[]; ends: readonly number[] } {
  const lower = text.toLocaleLowerCase();
  const parts: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let rawOffset = 0;
  let lowerOffset = 0;
  for (const character of text) {
    const lowerLength = character.toLocaleLowerCase().length;
    if (/\s/u.test(character)) {
      if (parts.length > 0 && parts[parts.length - 1] !== ' ') {
        parts.push(' ');
        starts.push(rawOffset);
        ends.push(rawOffset + character.length);
      } else if (ends.length > 0) ends[ends.length - 1] = rawOffset + character.length;
    } else {
      const normalized = lower.slice(lowerOffset, lowerOffset + lowerLength);
      parts.push(normalized);
      for (let index = 0; index < normalized.length; index += 1) {
        starts.push(rawOffset);
        ends.push(rawOffset + character.length);
      }
    }
    rawOffset += character.length;
    lowerOffset += lowerLength;
  }
  if (parts[parts.length - 1] === ' ') {
    parts.pop();
    starts.pop();
    ends.pop();
  }
  return { text: parts.join(''), starts, ends };
}

/** A quote wrapping more than the exact target cannot establish the speaker's stance. */
export function ambiguousJudgmentQuote(text: string, start: number, end: number): boolean {
  const closers = new Map([
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
    ['‘', '’'],
    ['"', '"'],
    ["'", "'"],
  ]);
  const stack: { close: string; offset: number }[] = [];
  for (let offset = 0; offset < text.length; offset += 1) {
    // The target's own literal content is evidence, not a second quotation grammar.
    if (offset === start) offset = end;
    if (offset >= text.length) break;
    const character = text[offset]!;
    if ((character === "'" || character === '’') && /[\p{L}\p{N}]/u.test(text[offset - 1] ?? '') && /[\p{L}\p{N}]/u.test(text[offset + 1] ?? '')) continue;
    const open = stack[stack.length - 1];
    if (open?.close === character) {
      stack.pop();
      if (
        open.offset < start &&
        offset >= end &&
        (stack.length > 0 || text.slice(open.offset + 1, start).trim() !== '' || text.slice(end, offset).trim() !== '')
      )
        return true;
    } else {
      const close = closers.get(character);
      if (close !== undefined) stack.push({ close, offset });
      else if (character === '”' || character === '」' || character === '』' || character === '’') return true;
    }
  }
  return stack.length > 0;
}
