import { describe, expect, it } from 'vitest';
import { isExplicitExternalEvidenceRequest } from './external-evidence-request.js';

describe('explicit external evidence requests', () => {
  it('requires an affirmative request rather than accepting a negated mention of search', () => {
    expect(isExplicitExternalEvidenceRequest('请查找这个条件的外部证据或反证。')).toBe(true);
    expect(isExplicitExternalEvidenceRequest('Please search external evidence for this requirement.')).toBe(true);
    expect(isExplicitExternalEvidenceRequest('不要查找外部证据，我只想用本地资料。')).toBe(false);
    expect(isExplicitExternalEvidenceRequest('外部证据还不够，我现在只想看本地资料。')).toBe(false);
    expect(isExplicitExternalEvidenceRequest('Please do not search external evidence for this requirement.')).toBe(false);
  });
});
