import { describe, expect, it } from 'vitest';
import { packOverlapUnits, planFileWindow, planStreamWindow, type CoverageTurnFacts, type CoverageUnitFacts } from './coverage-planning.js';

/**
 * F1-06: the pure window algebra (design §11, plan §20): budget-driven
 * merging, the context-only overlap, span-boundary chunking and the 10 MiB
 * paragraph file shape — without any I/O.
 */

function unit(sequence: number, tokens: number, id?: string): CoverageUnitFacts {
  return {
    spanId: id ?? `span-${sequence}`,
    sourceRevisionId: `revision-${sequence}`,
    sourceId: 'source-1',
    sequence,
    role: 'USER',
    estimatedTokens: tokens,
  };
}

function turn(sourceId: string, firstSeq: number, tokensPerRevision: number[]): CoverageTurnFacts {
  return {
    sourceId,
    revisions: tokensPerRevision.map((tokens, index) => ({
      spanId: `${sourceId}-span-${index}`,
      sourceRevisionId: `${sourceId}-revision-${index}`,
      sourceId,
      sequence: firstSeq + index,
      role: index === 0 ? 'USER' : 'AGENT_GENERATED',
      estimatedTokens: tokens,
    })),
  };
}

describe('coverage window planning (F1-06)', () => {
  it('merges consecutive whole turns under the token budget, never a turn count', () => {
    const turns = [turn('t1', 1, [30, 30]), turn('t2', 3, [30, 30]), turn('t3', 5, [30, 30])];
    const merged = planStreamWindow({
      turns,
      currentCursor: 0,
      partialThroughOrdinal: 0,
      targetTokens: 512,
      maxSpans: 32,
      splitRevision: () => [],
    });
    expect(merged.kind).toBe('WINDOW');
    if (merged.kind === 'WINDOW') {
      expect(merged.units).toHaveLength(6);
      expect(merged.coveredThroughSeq).toBe(6);
    }
    // A budget of 100 tokens fits exactly one 60-token turn per window.
    const tight = planStreamWindow({
      turns,
      currentCursor: 0,
      partialThroughOrdinal: 0,
      targetTokens: 100,
      maxSpans: 32,
      splitRevision: () => [],
    });
    expect(tight.kind).toBe('WINDOW');
    if (tight.kind === 'WINDOW') {
      expect(tight.units).toHaveLength(2);
      expect(tight.coveredThroughSeq).toBe(2);
    }
  });

  it('splits an oversized turn only along existing span boundaries', () => {
    const bigTurn = turn('t1', 1, [900, 20]);
    const paragraphs = [unit(1, 300, 'p1'), unit(1, 300, 'p2'), unit(1, 300, 'p3')];
    const plan = planStreamWindow({
      turns: [bigTurn],
      currentCursor: 0,
      partialThroughOrdinal: 0,
      targetTokens: 512,
      maxSpans: 32,
      splitRevision: () => paragraphs,
    });
    expect(plan.kind).toBe('WINDOW');
    if (plan.kind === 'WINDOW') {
      // One paragraph per window (300 + 300 > 512); the cursor waits.
      expect(plan.units.map((entry) => entry.spanId)).toEqual(['p1']);
      expect(plan.coveredThroughSeq).toBe(0);
      expect(plan.partialThroughOrdinal).toBe(1);
    }
    // Resume at the partial ordinal: the remaining paragraphs, then the stop.
    const resumed = planStreamWindow({
      turns: [bigTurn],
      currentCursor: 0,
      partialThroughOrdinal: 2,
      targetTokens: 512,
      maxSpans: 32,
      splitRevision: () => paragraphs,
    });
    expect(resumed.kind).toBe('WINDOW');
    if (resumed.kind === 'WINDOW') {
      expect(resumed.units.map((entry) => entry.spanId)).toEqual(['p3', 't1-span-1']);
      expect(resumed.coveredThroughSeq).toBe(2);
      expect(resumed.partialThroughOrdinal).toBe(0);
    }
  });

  it('retains the prompt identity when its final paragraph leaves the native Stop for the next window', () => {
    const bigTurn = turn('t1', 1, [900, 20]);
    const paragraphs = [unit(1, 256, 'p1'), unit(1, 256, 'p2')];
    const promptWindow = planStreamWindow({
      turns: [bigTurn],
      currentCursor: 0,
      partialThroughOrdinal: 0,
      targetTokens: 512,
      maxSpans: 32,
      splitRevision: () => paragraphs,
    });
    expect(promptWindow).toMatchObject({
      kind: 'WINDOW',
      coveredThroughSeq: 0,
      partialThroughOrdinal: 2,
      boundaryCloseAllowed: false,
    });
    const stopWindow = planStreamWindow({
      turns: [bigTurn],
      currentCursor: 0,
      partialThroughOrdinal: 2,
      targetTokens: 512,
      maxSpans: 32,
      splitRevision: () => paragraphs,
    });
    expect(stopWindow).toMatchObject({
      kind: 'WINDOW',
      coveredThroughSeq: 2,
      partialThroughOrdinal: 0,
      boundaryCloseAllowed: true,
    });
    if (stopWindow.kind === 'WINDOW') {
      expect(stopWindow.units.map((entry) => entry.spanId)).toEqual(['t1-span-1']);
    }
  });

  it('a single paragraph beyond the budget is a structural hole, never a character cut', () => {
    const bigTurn = turn('t1', 1, [900, 20]);
    const plan = planStreamWindow({
      turns: [bigTurn],
      currentCursor: 0,
      partialThroughOrdinal: 0,
      targetTokens: 512,
      maxSpans: 32,
      splitRevision: () => [unit(1, 900, 'only-paragraph')],
    });
    expect(plan.kind).toBe('STRUCTURAL_HOLE');
    if (plan.kind === 'STRUCTURAL_HOLE') {
      expect(plan.scanThroughSeq).toBe(2);
      expect(plan.turnUnits).toHaveLength(2);
    }
  });

  it('packs the overlap as whole revisions within the overlap budget', () => {
    const units = [unit(1, 40), unit(2, 40), unit(3, 40)];
    expect(packOverlapUnits(units, 100)).toHaveLength(2);
    expect(packOverlapUnits(units, 10)).toHaveLength(0);
  });

  it('chunks a 10 MiB file into bounded paragraph windows in canonical order', () => {
    // 10 MiB as 5120 two-KiB paragraphs ≈ 512 tokens each.
    const paragraphs = Array.from({ length: 5120 }, (_, index) => unit(index + 1, 512, `file-span-${index}`));
    const covered: string[] = [];
    let cursor = 0;
    for (let guard = 0; guard < 400; guard += 1) {
      const plan = planFileWindow({
        units: paragraphs.slice(cursor),
        targetTokens: 16384,
        maxSpans: 32,
      });
      if (plan.kind === 'NO_WORK') {
        break;
      }
      expect(plan.kind).toBe('WINDOW');
      if (plan.kind !== 'WINDOW') {
        return;
      }
      // 512-token units at a 16384-token budget: exactly 32 per window (the
      // span cap binds at the same time).
      expect(plan.units).toHaveLength(32);
      covered.push(...plan.units.map((entry) => entry.spanId));
      cursor += plan.coveredCount;
    }
    expect(cursor).toBe(5120);
    // Canonical order preserved, no span repeated.
    expect(covered).toEqual(paragraphs.map((entry) => entry.spanId));
  });

  it('a file paragraph beyond the budget holes instead of truncating', () => {
    const plan = planFileWindow({
      units: [unit(1, 20_000, 'huge-paragraph')],
      targetTokens: 16384,
      maxSpans: 32,
    });
    expect(plan.kind).toBe('STRUCTURAL_HOLE');
  });
});
