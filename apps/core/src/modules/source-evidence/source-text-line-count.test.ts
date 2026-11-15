import { describe, expect, it } from 'vitest';
import { sourceTextLineCount } from './source-evidence-values.js';

describe('whole Source text span line coordinates', () => {
  it.each([
    ['', 1],
    ['single line', 1],
    ['\n', 2],
    ['a\n', 2],
    ['\n\nlast', 3],
    ['a\r\nb\r\n', 3],
    ['a\rb', 1],
    ['中😀\n文𐀀', 2],
    ['a\u2028b\u2029c', 1],
    ['\ud800\n\udc00', 2],
  ] as const)('preserves exact LF coordinates for %j', (text, endLine) => {
    expect(sourceTextLineCount(text)).toBe(endLine);
  });

  it('preserves the existing end-line contract across mixed Unicode and newline boundaries', () => {
    const units = ['a', '\n', '\r', '😀', '\u2028', '\ud800'];
    for (const first of units) {
      for (const second of units) {
        for (const third of units) {
          const text = first + second + third;
          expect(sourceTextLineCount(text)).toBe(text.split('\n').length);
        }
      }
    }
  });
});
