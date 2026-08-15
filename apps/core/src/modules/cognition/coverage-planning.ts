/**
 * Automatic coverage window planning (F1-06, detailed design §11): pure
 * functions over prepared subject facts. A complete ConnectorTurn is the
 * primary unit; the worker merges consecutive complete turns under the active
 * model input budget — never a fixed turn count. A single oversized turn is
 * split only along existing EvidenceSpan/paragraph boundaries; a unit that
 * cannot be split becomes a structural HOLE instead of an arbitrary character
 * cut. Files follow their canonical paragraph spans in order.
 */

/**
 * Fixed token approximation (no tokenizer dependency in F1): one token ≈
 * four UTF-8 bytes, the conservative English/code ratio; it only ever sizes
 * Sapilume's own window budget, never bills anyone.
 */
export const DISTILLATION_APPROX_BYTES_PER_TOKEN = 4;

/**
 * Hard bound on the spans one window request carries. Keeps the model request
 * bounded independently of the token estimate; chunking follows it exactly
 * like the token budget.
 */
export const DISTILLATION_WINDOW_MAX_SPANS = 32;

/**
 * Hard bound on the revisions one stream-window planning read scans. Planning
 * is sequential and resumes at the durable cursor, so the bound only shapes
 * one pass, never what gets covered.
 */
export const STREAM_WINDOW_REVISION_READ_LIMIT = 64;

export function estimateSpanTokens(quoteUtf8Bytes: number): number {
  return Math.max(1, Math.ceil(quoteUtf8Bytes / DISTILLATION_APPROX_BYTES_PER_TOKEN));
}

/** One ordered content unit of a subject window (one span of one revision). */
export interface CoverageUnitFacts {
  readonly spanId: string;
  readonly sourceRevisionId: string;
  readonly sourceId: string;
  /** Stream: the revision's acceptance sequence; file: the span's 1-based ordinal. */
  readonly sequence: number;
  readonly role: 'USER' | 'AGENT_GENERATED' | 'DOCUMENT';
  readonly estimatedTokens: number;
}

/** One complete conversation turn as the planner sees it (canonical units). */
export interface CoverageTurnFacts {
  readonly sourceId: string;
  readonly revisions: readonly CoverageUnitFacts[];
}

export type StreamWindowPlan =
  | {
      readonly kind: 'WINDOW';
      readonly units: readonly CoverageUnitFacts[];
      /** Acceptance sequence this window leaves the contiguous cursor at. */
      readonly coveredThroughSeq: number;
      /** Paragraph units covered inside the still-open first revision (0 when none). */
      readonly partialThroughOrdinal: number;
      readonly lastTurnSourceId: string;
      /** True only when the window ends after a complete native turn. */
      readonly boundaryCloseAllowed: boolean;
    }
  | {
      readonly kind: 'STRUCTURAL_HOLE';
      readonly unit: CoverageUnitFacts;
      /** The whole native turn is unprocessable, not only the offending span. */
      readonly turnUnits: readonly CoverageUnitFacts[];
      readonly scanThroughSeq: number;
    }
  | { readonly kind: 'NO_WORK' };

export type FileWindowPlan =
  | {
      readonly kind: 'WINDOW';
      readonly units: readonly CoverageUnitFacts[];
      /** How many leading units this window covers (the cursor delta). */
      readonly coveredCount: number;
    }
  | { readonly kind: 'STRUCTURAL_HOLE'; readonly unit: CoverageUnitFacts }
  | { readonly kind: 'NO_WORK' };

/**
 * Merges consecutive complete turns under the token and span budgets. The
 * first revision of the first turn may still be mid-split from a previous
 * chunk window (partialThroughOrdinal); every later revision starts whole.
 */
export function planStreamWindow(input: {
  readonly turns: readonly CoverageTurnFacts[];
  readonly currentCursor: number;
  readonly partialThroughOrdinal: number;
  readonly targetTokens: number;
  readonly maxSpans: number;
  /** Paragraph units of one oversized revision, in canonical order. */
  readonly splitRevision: (unit: CoverageUnitFacts) => readonly CoverageUnitFacts[];
}): StreamWindowPlan {
  const turns = input.turns.filter((turn) => turn.revisions.length > 0);
  const first = turns[0];
  if (first === undefined) {
    return { kind: 'NO_WORK' };
  }
  if (input.partialThroughOrdinal > 0) {
    // The first revision is mid-split from a previous chunk window: it always
    // resumes the split path, never merges as a whole canonical unit again.
    return chunkOversizedTurn(input, first);
  }
  const firstTokens = turnTokens(first, input.partialThroughOrdinal, input.splitRevision);
  if (firstTokens > input.targetTokens || effectiveUnitCount(first, input.partialThroughOrdinal, input.splitRevision) > input.maxSpans) {
    return chunkOversizedTurn(input, first);
  }
  const picked: CoverageTurnFacts[] = [first];
  let tokens = firstTokens;
  let spans = first.revisions.length;
  for (const turn of turns.slice(1)) {
    const nextTokens = turnTokens(turn, 0, input.splitRevision);
    if (
      tokens + nextTokens > input.targetTokens ||
      spans + turn.revisions.length > input.maxSpans
    ) {
      break;
    }
    picked.push(turn);
    tokens += nextTokens;
    spans += turn.revisions.length;
  }
  const units = picked.flatMap((turn) => turn.revisions);
  const lastTurn = picked[picked.length - 1] ?? first;
  const lastRevision = lastTurn.revisions[lastTurn.revisions.length - 1];
  if (lastRevision === undefined) {
    return { kind: 'NO_WORK' };
  }
  return {
    kind: 'WINDOW',
    units,
    coveredThroughSeq: lastRevision.sequence,
    partialThroughOrdinal: 0,
    lastTurnSourceId: lastTurn.sourceId,
    boundaryCloseAllowed: true,
  };
}

/** The overlap context of the previous window's last turn: whole revisions
 * within the overlap budget, context only — never coverage. */
export function packOverlapUnits(
  units: readonly CoverageUnitFacts[],
  overlapTokens: number,
): readonly CoverageUnitFacts[] {
  const picked: CoverageUnitFacts[] = [];
  let tokens = 0;
  for (const unit of units) {
    if (tokens + unit.estimatedTokens > overlapTokens) {
      break;
    }
    picked.push(unit);
    tokens += unit.estimatedTokens;
  }
  return picked;
}

/** Packs one file's paragraph-ordered units into the next budget-safe chunk. */
export function planFileWindow(input: {
  readonly units: readonly CoverageUnitFacts[];
  readonly targetTokens: number;
  readonly maxSpans: number;
}): FileWindowPlan {
  const picked: CoverageUnitFacts[] = [];
  let tokens = 0;
  for (const unit of input.units) {
    if (unit.estimatedTokens > input.targetTokens && picked.length === 0) {
      return { kind: 'STRUCTURAL_HOLE', unit };
    }
    if (tokens + unit.estimatedTokens > input.targetTokens || picked.length >= input.maxSpans) {
      break;
    }
    picked.push(unit);
    tokens += unit.estimatedTokens;
  }
  if (picked.length === 0) {
    return { kind: 'NO_WORK' };
  }
  return { kind: 'WINDOW', units: picked, coveredCount: picked.length };
}

function turnTokens(
  turn: CoverageTurnFacts,
  partialThroughOrdinal: number,
  splitRevision: (unit: CoverageUnitFacts) => readonly CoverageUnitFacts[],
): number {
  return effectiveUnits(turn, partialThroughOrdinal, splitRevision).reduce(
    (sum, unit) => sum + unit.estimatedTokens,
    0,
  );
}

function effectiveUnitCount(
  turn: CoverageTurnFacts,
  partialThroughOrdinal: number,
  splitRevision: (unit: CoverageUnitFacts) => readonly CoverageUnitFacts[],
): number {
  return effectiveUnits(turn, partialThroughOrdinal, splitRevision).length;
}

/** The turn's remaining units: a mid-split first revision contributes only
 * its uncovered paragraph units; an oversized later revision stays its whole
 * canonical unit for the merge estimate (it is split only when chunking). */
function effectiveUnits(
  turn: CoverageTurnFacts,
  partialThroughOrdinal: number,
  splitRevision: (unit: CoverageUnitFacts) => readonly CoverageUnitFacts[],
): readonly CoverageUnitFacts[] {
  const first = turn.revisions[0];
  if (first === undefined || partialThroughOrdinal === 0) {
    return turn.revisions;
  }
  const rest = splitRevision(first).slice(partialThroughOrdinal);
  return [...rest, ...turn.revisions.slice(1)];
}

/**
 * Chunks one turn that cannot fit whole: whole revisions pack in order; the
 * first too-big revision splits along its existing paragraph spans; a unit or
 * paragraph that alone exceeds the budget is a structural HOLE, never an
 * arbitrary cut.
 */
function chunkOversizedTurn(
  input: {
    readonly currentCursor: number;
    readonly partialThroughOrdinal: number;
    readonly targetTokens: number;
    readonly maxSpans: number;
    readonly splitRevision: (unit: CoverageUnitFacts) => readonly CoverageUnitFacts[];
  },
  turn: CoverageTurnFacts,
): StreamWindowPlan {
  const revisions = turn.revisions;
  const picked: CoverageUnitFacts[] = [];
  let tokens = 0;
  let cursor = input.currentCursor;
  let partial = 0;
  for (let index = 0; index < revisions.length; index += 1) {
    const unit = revisions[index] as CoverageUnitFacts;
    const resumingSplit = index === 0 && input.partialThroughOrdinal > 0;
    const fitsAlone = !resumingSplit && unit.estimatedTokens <= input.targetTokens;
    if (fitsAlone) {
      if (tokens + unit.estimatedTokens > input.targetTokens || picked.length >= input.maxSpans) {
        break;
      }
      picked.push(unit);
      tokens += unit.estimatedTokens;
      cursor = unit.sequence;
      partial = 0;
      continue;
    }
    // The oversized revision: only ever the first unpacked one.
    if (picked.length > 0) {
      break;
    }
    const splitFrom = index === 0 ? input.partialThroughOrdinal : 0;
    const subUnits = input.splitRevision(unit);
    if (subUnits.length < splitFrom) {
      return structuralTurnHole(turn, unit);
    }
    if (subUnits.length === splitFrom) {
      // The preceding window consumed every paragraph of this revision but
      // intentionally kept the cursor before it until the native turn's Stop
      // can be handled. Continue with the next revision of the same turn.
      continue;
    }
    for (let ordinal = splitFrom; ordinal < subUnits.length; ordinal += 1) {
      const subUnit = subUnits[ordinal] as CoverageUnitFacts;
      if (subUnit.estimatedTokens > input.targetTokens) {
        if (picked.length === 0) {
          return structuralTurnHole(turn, subUnit);
        }
        return {
          kind: 'WINDOW',
          units: picked,
          coveredThroughSeq: cursor,
          partialThroughOrdinal: ordinal,
          lastTurnSourceId: turn.sourceId,
          boundaryCloseAllowed: false,
        };
      }
      if (tokens + subUnit.estimatedTokens > input.targetTokens || picked.length >= input.maxSpans) {
        return {
          kind: 'WINDOW',
          units: picked,
          coveredThroughSeq: cursor,
          partialThroughOrdinal: ordinal,
          lastTurnSourceId: turn.sourceId,
          boundaryCloseAllowed: false,
        };
      }
      picked.push(subUnit);
      tokens += subUnit.estimatedTokens;
      partial = ordinal + 1;
    }
    // When later native revisions remain, retain the paragraph ordinal and
    // cursor-before-revision identity. That lets the next window reread this
    // prompt and continue into its Stop without fabricating an invalid-order
    // turn. A later whole revision resets `partial` in the fits branch.
    if (index === revisions.length - 1) {
      cursor = unit.sequence;
      partial = 0;
    } else {
      partial = subUnits.length;
    }
  }
  if (picked.length === 0) {
    return { kind: 'NO_WORK' };
  }
  return {
    kind: 'WINDOW',
    units: picked,
    coveredThroughSeq: cursor,
    partialThroughOrdinal: partial,
    lastTurnSourceId: turn.sourceId,
    boundaryCloseAllowed:
      partial === 0 && cursor === turn.revisions.at(-1)?.sequence,
  };
}

function structuralTurnHole(
  turn: CoverageTurnFacts,
  unit: CoverageUnitFacts,
): Extract<StreamWindowPlan, { readonly kind: 'STRUCTURAL_HOLE' }> {
  return {
    kind: 'STRUCTURAL_HOLE',
    unit,
    turnUnits: turn.revisions,
    scanThroughSeq: turn.revisions.at(-1)?.sequence ?? unit.sequence,
  };
}
