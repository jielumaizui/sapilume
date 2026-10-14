import { describe, expect, it } from 'vitest';
import { buildTaskQuery, TASK_QUERY_MAX_CHARS } from './task-query.js';

describe('TaskQuery Unicode segmentation compatibility corpus', () => {
  it('preserves sentence boundaries and exact UTF-16 offsets across supported Node releases', () => {
    const text = '请比较上海与苏州。不要包含退款！Compare café and 東京. Never publish 👩‍💻 data.';
    const segments = [...new Intl.Segmenter('zh-Hans', { granularity: 'sentence' }).segment(text)];
    expect(segments.map(({ segment }) => segment)).toEqual(['请比较上海与苏州。', '不要包含退款！', 'Compare café and 東京. ', 'Never publish 👩‍💻 data.']);
    for (const { segment, index } of segments) expect(text.slice(index, index + segment.length)).toBe(segment);
  });
  it.each([
    ['中文', '比较上海与苏州2026-09-17的订单，不要把退款计算为新增订单。', ['上海', '苏州', '不要', '2026-09-17']],
    ['Unicode', 'Compare café and 東京. Do not include cancelled orders.', ['café', '東京', 'not']],
    ['末尾修正', `请解释变化。${'普通背景材料。'.repeat(1000)}更正：只看星云-7，不要包含北辰项目。`, ['不要', '更正', '项目']],
    ['中间硬限制', `请分析。${'背景。'.repeat(400)}必须使用同一口径，不得补造缺失月份。${'背景。'.repeat(1000)}最后比较结果。`, ['必须', '不得']],
  ])('preserves %s facts and exact spans within the real query budget', (_label, original, required) => {
    const query = buildTaskQuery(original);
    expect(query.text.length).toBeLessThanOrEqual(TASK_QUERY_MAX_CHARS);
    for (const term of required) expect(query.text).toContain(term);
    for (const span of query.spans) expect(original.slice(span.startChar, span.endChar)).toBe(span.text);
    expect(query.terms.length).toBeLessThanOrEqual(32);
    expect(query.terms.every((term) => term.length <= 64)).toBe(true);
    if (original.length > TASK_QUERY_MAX_CHARS) {
      expect(query.truncated).toBe(true);
      expect(query.spans[0]!.startChar).toBe(0);
      expect(query.spans.at(-1)!.endChar).toBe(original.length);
    }
  });
  it('keeps rare negation and dates after a repeated preamble in the actual worker terms', () => {
    const query = buildTaskQuery(`${'sales margin changes background. '.repeat(500)}Actually, never include nebula-7 before 2026-09-17.`);
    expect(query.terms).toEqual(expect.arrayContaining(['never', 'nebula-7', '2026-09-17']));
    expect(query.correctionSpans.length).toBeGreaterThan(0);
    expect(query.negationSpans.length).toBeGreaterThan(0);
    expect(query.temporalSpans.length).toBeGreaterThan(0);
  });
  it('gives both contiguous ends a quarter of the available budget without charging imaginary gaps', () => {
    const query = buildTaskQuery(`请比较。${'背景说明。'.repeat(2000)}不要发布。`);
    expect(query.spans[0]!.text.length).toBeGreaterThan(1000);
    expect(query.spans.at(-1)!.text.length).toBeGreaterThan(1000);
    expect(query.text.length).toBeLessThanOrEqual(4096);
  });
  it('omits an oversized unbroken sentence whole and reports the unresolved limit', () => {
    const original = `${'x'.repeat(5000)} do not grant permission`;
    const query = buildTaskQuery(original);
    expect(query.text).toBe('');
    expect(query.unresolved).toEqual(['OVERSIZED_SENTENCE', 'MISSING_GOAL']);
    expect(query.truncated).toBe(true);
  });
  it('keeps a short exact query intact without requesting remote interpretation', () => {
    const original = '比较 nebula-7 在2026-09-17前后的订单。';
    const query = buildTaskQuery(original);
    expect(query.text).toBe(original);
    expect(query.truncated).toBe(false);
    expect(query.unresolved).toEqual([]);
    expect(buildTaskQuery('同上').unresolved).toEqual(['UNRESOLVED_REFERENCE']);
  });
  it('keeps internal whitespace without inflating a short query beyond its budget', () => {
    const original = `比较项目。\n\n${'背景。'.repeat(80)}不要发布。`;
    const query = buildTaskQuery(original, 256);
    expect(query.text).toBe(original);
    expect(query.spans).toEqual([{ startChar: 0, endChar: original.length, text: original }]);
    expect(query.text.length).toBeLessThanOrEqual(256);
  });
});
