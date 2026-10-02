import { describe, expect, it } from 'vitest';
import { CONTEXT_LIST_HEADER, CONTEXT_LIMIT_NOTICE, compareContextSamePool, selectContextLines } from './context-policy-selection.js';

describe('Context complete-line selection', () => {
  it('reserves item and character capacity for protected facts before ordinary matches', () => {
    const result = selectContextLines({
      candidates: [
        { revisionId: 'ordinary', lineChars: 100, protected: false },
        { revisionId: 'directive', lineChars: 80, protected: true },
      ],
      maxItems: 1,
      maxChars: CONTEXT_LIST_HEADER.length + CONTEXT_LIMIT_NOTICE.length + 100,
      optionalBudgetPercent: 100,
    });
    expect(result.selectedRevisionIds).toEqual(['directive']);
    expect(result.excludedOrdinaryRevisionIds).toEqual(['ordinary']);
  });

  it('excludes an overlong protected line intact and withholds ordinary conclusions', () => {
    const result = selectContextLines({
      candidates: [
        { revisionId: 'long-directive', lineChars: 300, protected: true },
        { revisionId: 'short-fact', lineChars: 60, protected: false },
      ],
      maxItems: 2,
      maxChars: CONTEXT_LIST_HEADER.length + 100,
      optionalBudgetPercent: 100,
    });
    expect(result.selectedRevisionIds).toEqual([]);
    expect(result.excludedProtectedRevisionIds).toEqual(['long-directive']);
    expect(result.excludedOrdinaryRevisionIds).toEqual(['short-fact']);
  });

  it('applies an optional cap to the complete ordinary prefix without moving protected facts', () => {
    const candidates = [
      { revisionId: 'directive', lineChars: 30, protected: true },
      { revisionId: 'first', lineChars: 40, protected: false },
      { revisionId: 'second', lineChars: 40, protected: false },
      { revisionId: 'third', lineChars: 20, protected: false },
    ];
    const base = { candidates, maxItems: 4, maxChars: CONTEXT_LIST_HEADER.length + CONTEXT_LIMIT_NOTICE.length + 130 };
    expect(selectContextLines({ ...base, optionalBudgetPercent: 100 }).selectedRevisionIds).toEqual(['directive', 'first', 'second', 'third']);
    const compact = selectContextLines({ ...base, optionalBudgetPercent: 50 });
    expect(compact.fullOrdinaryChars).toBe(100);
    expect(compact.selectedOrdinaryChars).toBe(40);
    expect(compact.selectedRevisionIds).toEqual(['directive', 'first']);
    expect(compact.excludedOrdinaryRevisionIds).toEqual(['second', 'third']);
  });

  it('compares an actual frozen Pack to the same pool and protects required items', () => {
    const input = {
      candidates: [
        { revisionId: 'directive', lineChars: 30, protected: true, selected: true },
        { revisionId: 'needed', lineChars: 40, protected: false, selected: true },
        { revisionId: 'irrelevant', lineChars: 40, protected: false, selected: true },
        { revisionId: 'tail', lineChars: 20, protected: false, selected: true },
      ],
      maxItems: 4,
      maxChars: CONTEXT_LIST_HEADER.length + CONTEXT_LIMIT_NOTICE.length + 130,
      neededRevisionIds: ['needed'],
      irrelevantRevisionIds: ['irrelevant'],
      optionalBudgetPercent: 75 as const,
    };
    expect(compareContextSamePool(input)).toEqual({
      state: 'READY',
      baselineRevisionIds: ['directive', 'needed', 'irrelevant', 'tail'],
      candidateRevisionIds: ['directive', 'needed'],
      droppedIrrelevantCount: 1,
      baselineOrdinaryChars: 100,
      candidateOrdinaryChars: 40,
    });
    expect(compareContextSamePool({ ...input, neededRevisionIds: ['tail'] })).toEqual({
      state: 'HARD_FAILURE',
      reason: 'NEEDED_ITEM_LOST',
    });
    expect(
      compareContextSamePool({
        ...input,
        candidates: input.candidates.map((item) => (item.revisionId === 'tail' ? { ...item, selected: false } : item)),
      }),
    ).toEqual({ state: 'INPUT_UNAVAILABLE', reason: 'BASELINE_FRAME_MISMATCH' });
  });

  it('compares the next budget with the actual approved 75% Pack', () => {
    expect(
      compareContextSamePool({
        candidates: [
          { revisionId: 'first', lineChars: 40, protected: false, selected: true },
          { revisionId: 'second', lineChars: 30, protected: false, selected: false },
        ],
        maxItems: 2,
        maxChars: CONTEXT_LIST_HEADER.length + CONTEXT_LIMIT_NOTICE.length + 70,
        neededRevisionIds: [],
        irrelevantRevisionIds: ['first'],
        baselineOptionalBudgetPercent: 75,
        optionalBudgetPercent: 50,
      }),
    ).toEqual({
      state: 'READY',
      baselineRevisionIds: ['first'],
      candidateRevisionIds: [],
      droppedIrrelevantCount: 1,
      baselineOrdinaryChars: 40,
      candidateOrdinaryChars: 0,
    });
  });
});
