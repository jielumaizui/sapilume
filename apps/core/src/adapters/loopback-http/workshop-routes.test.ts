import { describe, expect, it } from 'vitest';
import { decodeQualityCursor, qualityCursorMatchesStatuses } from './workshop-routes.js';

describe('Workshop quality timeline cursor', () => {
  it('is canonical, bounded and bound to the normalized status filter', () => {
    const encoded = Buffer.from(
      JSON.stringify({
        version: 1,
        highSequence: 20,
        beforeSequence: 11,
        statuses: ['OPEN', 'RESOLVED'],
      }),
      'utf8',
    ).toString('base64url');
    const cursor = decodeQualityCursor(encoded);
    expect(cursor).not.toBeNull();
    expect(qualityCursorMatchesStatuses(cursor!, ['OPEN', 'RESOLVED'])).toBe(true);
    expect(qualityCursorMatchesStatuses(cursor!, ['OPEN'])).toBe(false);
    expect(decodeQualityCursor(`${encoded}=`)).toBeNull();
    expect(decodeQualityCursor('a'.repeat(513))).toBeNull();
    expect(
      decodeQualityCursor(
        Buffer.from(
          JSON.stringify({
            version: 1,
            highSequence: 20,
            beforeSequence: 21,
            statuses: ['OPEN', 'OPEN'],
          }),
        ).toString('base64url'),
      ),
    ).toEqual(expect.objectContaining({ statuses: ['OPEN', 'OPEN'] }));
  });
});
