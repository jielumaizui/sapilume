import { describe, expect, it } from 'vitest';
import { revision } from './global-context-fixtures.js';
import { CONTEXT_LIMIT_NOTICE, CONTEXT_LIST_HEADER } from './context-policy-selection.js';
import { renderContextLine, renderContextList, renderContextSelection } from './context-selection-renderer.js';

describe('actual Context body golden and UTF-8 budget', () => {
  const directive = revision('directive-1', {
    type: 'UserDirective',
    statement: '不要把退款计为新增。原因未知。',
    applicability: { summary: '订单审查', activities: ['审计'], objects: ['星云-7'], toolsTechnologies: [], environments: ['上海'], audiences: [] },
    temporalValidity: { kind: 'EFFECTIVE_DURING', effectiveFromMs: 100, expiresAtMs: 200 },
    conflictNotice: 'CONFLICTING_CURRENT_COGNITION',
    assertion: 'SOURCE_ASSERTED_UNVERIFIED',
    provenanceHealth: 'DEGRADED',
  });
  const packaged = [{ revision: directive, evidenceSpans: [], evidenceContents: [] }];

  it('delivers negation, conditions, time, conflict, unknown, health and the exact revision reference', () => {
    const line = renderContextLine(directive);
    for (const text of ['不要', '原因未知', '星云-7', '上海', '100', '200', 'CONFLICT', 'unverified', 'source=DEGRADED', 'ref=directive-1'])
      expect(line).toContain(text);
    const budget = Buffer.byteLength(CONTEXT_LIST_HEADER + line, 'utf8');
    expect(budget).toBeGreaterThan((CONTEXT_LIST_HEADER + line).length);
    const output = renderContextSelection({
      packaged,
      hasTaskTerms: true,
      asOfMs: 150,
      maxItems: 1,
      maxChars: budget,
      optionalBudgetPercent: 100,
      checkDeadline: () => undefined,
    });
    expect(output.evidenceList).toBe(CONTEXT_LIST_HEADER + line);
    expect(Buffer.byteLength(output.evidenceList, 'utf8')).toBe(budget);
    expect(output.truncated).toBe(false);
  });

  it('reports uncovered protected material instead of emitting an ordinary opposite conclusion', () => {
    const output = renderContextSelection({
      packaged: [
        ...packaged,
        {
          revision: revision('ordinary', {
            type: 'WorldClaim',
            statement: '退款全部计为新增。',
          }),
          evidenceSpans: [],
          evidenceContents: [],
        },
      ],
      hasTaskTerms: true,
      asOfMs: 150,
      maxItems: 2,
      maxChars: 256,
      optionalBudgetPercent: 100,
      checkDeadline: () => undefined,
    });
    expect(output.evidenceList).toBe(CONTEXT_LIMIT_NOTICE);
    expect(output.items).toEqual([]);
    expect(output.truncated).toBe(true);
    expect(Buffer.byteLength(output.evidenceList, 'utf8')).toBeLessThanOrEqual(256);
  });

  it('uses the same body for a limited live Pack and the corresponding frozen same-pool arm', () => {
    const line = renderContextLine(revision('selected'));
    expect(renderContextList([line], true)).toBe(CONTEXT_LIST_HEADER + line + CONTEXT_LIMIT_NOTICE);
    expect(renderContextList([], true)).toBe(CONTEXT_LIMIT_NOTICE);
    expect(renderContextList([], false)).toBe('');
  });

  it('keeps a compact stable UUID citation while the Pack item retains the exact revision identity', () => {
    const id = '12345678-1234-4567-890a-1234567890ab';
    const candidate = revision(id);
    const line = renderContextLine(candidate);
    expect(line).toContain('ref=12345678');
    expect(line).toContain('time=STANDING');
    expect(line).not.toContain(`ref=${id}`);
    const output = renderContextSelection({
      packaged: [{ revision: candidate, evidenceSpans: [], evidenceContents: [] }],
      hasTaskTerms: true,
      asOfMs: 150,
      maxItems: 1,
      maxChars: 2200,
      optionalBudgetPercent: 100,
      checkDeadline: () => undefined,
    });
    expect(output.items[0]?.revisionId).toBe(id);
  });
});
