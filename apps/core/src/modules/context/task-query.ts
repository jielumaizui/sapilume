import { extractRetrievalTerms } from './retrieval-terms.js';

export const TASK_QUERY_VERSION = 'task-query-v1';
export const TASK_QUERY_MAX_CHARS = 4096;
const sentenceSegments = new Intl.Segmenter('zh-Hans', { granularity: 'sentence' });
const gap = '\n[…]\n';
const constraint = /不要|不得|不能|禁止|必须|仅|只限|至少|至多|except|only|must|without|\bnot\b|\bnever\b/iu;
const correction = /更正|纠正|修正|补充|改为|其实|并非|不是|不要|correction|actually|instead|rather than/iu;
const time = /\d{4}[-年/]\d{1,2}|\d{1,2}月|今天|昨天|本周|上周|去年|今年|过去|截至|之后|之前|today|yesterday|since|before|after|last (?:week|month|year)/iu;
const goal = /请|帮|分析|解释|比较|查找|查明|回答|判断|find|explain|compare|analy[sz]e|\bwhat\b|\bhow\b|\bwhy\b/iu;

export interface TaskQuerySpan {
  readonly startChar: number;
  readonly endChar: number;
  readonly text: string;
}
export interface TaskQuery {
  readonly version: typeof TASK_QUERY_VERSION;
  readonly text: string;
  readonly spans: readonly TaskQuerySpan[];
  readonly terms: readonly string[];
  readonly objectiveSpan: number | null;
  readonly objectTerms: readonly string[];
  readonly constraintSpans: readonly number[];
  readonly temporalSpans: readonly number[];
  readonly negationSpans: readonly number[];
  readonly correctionSpans: readonly number[];
  readonly truncated: boolean;
  readonly unresolved: readonly ('OVERSIZED_SENTENCE' | 'MISSING_GOAL' | 'UNRESOLVED_REFERENCE')[];
}

function sentences(text: string): TaskQuerySpan[] {
  const spans: TaskQuerySpan[] = [];
  for (const sentence of sentenceSegments.segment(text)) {
    let offset = sentence.index;
    for (const clause of sentence.segment.split(/(?<=[;；\n])/u)) {
      if (clause.trim().length > 0) spans.push({ startChar: offset, endChar: offset + clause.length, text: clause });
      offset += clause.length;
    }
  }
  return spans;
}

/** Sentence cuts retain original offsets; an unfit sentence is omitted whole, never turned into its opposite. */
export function buildTaskQuery(text: string, maxChars = TASK_QUERY_MAX_CHARS): TaskQuery {
  if (!Number.isInteger(maxChars) || maxChars < 256 || maxChars > TASK_QUERY_MAX_CHARS) throw new Error('TASK_QUERY_BUDGET_INVALID');
  const all = text.length <= maxChars ? (text.trim().length === 0 ? [] : [{ startChar: 0, endChar: text.length, text }]) : sentences(text);
  const picked = new Set<number>();
  let available = maxChars;
  const take = (index: number, quota: number): number => {
    if (picked.has(index)) return 0;
    const span = all[index]!;
    const adjacent =
      Number(picked.has(index - 1) && all[index - 1]?.endChar === span.startChar) + Number(picked.has(index + 1) && all[index + 1]?.startChar === span.endChar);
    const size = span.text.length + (picked.size === 0 || adjacent === 1 ? 0 : adjacent === 2 ? -gap.length : gap.length);
    if (size > available || size > quota) return 0;
    picked.add(index);
    available -= size;
    return size;
  };
  if (text.length <= maxChars)
    all.forEach((_, index) => {
      picked.add(index);
    });
  else {
    let head = Math.floor(maxChars / 4),
      tail = head;
    for (let index = 0; index < all.length && head > 0; index += 1) {
      const spent = take(index, head);
      if (spent === 0) break;
      head -= spent;
    }
    for (let index = all.length - 1; index >= 0 && tail > 0; index -= 1) {
      const spent = take(index, tail);
      if (spent === 0) break;
      tail -= spent;
    }
    const ranked = all.map((span, index) => ({
      index,
      priority: correction.test(span.text) ? 0 : constraint.test(span.text) ? 1 : time.test(span.text) ? 2 : 3,
    }));
    ranked.sort((left, right) => left.priority - right.priority || right.index - left.index);
    for (const item of ranked) take(item.index, available);
  }
  const spans: TaskQuerySpan[] = [];
  for (const index of [...picked].sort((left, right) => left - right)) {
    const span = all[index]!,
      previous = spans.at(-1);
    if (previous?.endChar === span.startChar) spans[spans.length - 1] = { ...previous, endChar: span.endChar, text: previous.text + span.text };
    else spans.push(span);
  }
  const truncated = picked.size < all.length;
  const bounded = spans.map((span) => span.text).join(gap);
  const terms = extractRetrievalTerms(bounded);
  const matching = (expression: RegExp) => spans.flatMap((span, index) => (expression.test(span.text) ? [index] : []));
  const objectiveSpan = spans.findIndex((span) => goal.test(span.text));
  return {
    version: TASK_QUERY_VERSION,
    text: bounded,
    spans,
    terms,
    objectiveSpan: objectiveSpan < 0 ? null : objectiveSpan,
    objectTerms: terms.filter((term) => !constraint.test(term)),
    constraintSpans: matching(constraint),
    temporalSpans: matching(time),
    negationSpans: matching(/不要|不能|并非|不是|无|\bnot\b|\bno\b|\bnever\b|without/iu),
    correctionSpans: matching(correction),
    truncated,
    unresolved: [
      ...(all.some((span) => span.text.length > maxChars) ? ['OVERSIZED_SENTENCE' as const] : []),
      ...(bounded.trim().length === 0 ? ['MISSING_GOAL' as const] : []),
      ...(/^(?:做那个|按之前的|同上|do that|same as before)[。.!?\s]*$/iu.test(bounded.trim()) ? ['UNRESOLVED_REFERENCE' as const] : []),
    ],
  };
}
