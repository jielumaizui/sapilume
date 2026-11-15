import { describe, expect, it } from 'vitest';
import { interpretJudgmentFeedback } from './judgment-signal.js';

const statement = '选择生产依赖时必须检查维护历史和退出成本';
const target = { revisionId: 'revision-a', statement, packId: 'pack-a', renderConfirmed: true };

describe('exact judgment feedback interpretation', () => {
  it('preserves the original complete first-person assertion while excluding the same words inside a quotation', () => {
    const statement = 'I agree that when choosing a production dependency I check for a counterexample.';
    const quoted = { ...target, statement };
    expect(interpretJudgmentFeedback(statement, [quoted])?.kinds).toEqual(['AFFIRMS_STANDARD']);
    expect(interpretJudgmentFeedback(`“${statement}”`, [quoted])).toBeNull();
    expect(interpretJudgmentFeedback(`“${statement}” I disagree.`, [quoted])?.kinds).toEqual(['REJECTS_STANDARD']);
    expect(interpretJudgmentFeedback(`${statement}?`, [{ ...quoted, statement: `${statement}?` }])).toBeNull();
  });
  it.each([
    'I check for a counterexample before choosing a production dependency.',
    'I avoid a not useful rule when evidence is unsure.',
    '我会检查反例，剔除没有用且不确定的规则。',
    'just shown is a label, not evidence of presentation.',
  ])('excludes the exact target from stance and presentation classification: %s', (statement) => {
    const quoted = { ...target, statement };
    expect(interpretJudgmentFeedback(`“${statement}” I agree.`, [quoted])).toMatchObject({ kinds: ['AFFIRMS_STANDARD'], packId: null });
    expect(interpretJudgmentFeedback(`“${statement}” 我不同意。`, [quoted])).toMatchObject({ kinds: ['REJECTS_STANDARD'], packId: null });
    expect(interpretJudgmentFeedback(`I saw what you showed: “${statement}”, it was useful.`, [quoted])).toMatchObject({
      kinds: ['REPORTS_USEFUL'],
      packId: 'pack-a',
    });
    expect(interpretJudgmentFeedback(`“${statement}” Here is a counterexample.`, [quoted])?.kinds).toEqual(['PROVIDES_COUNTEREXAMPLE']);
    expect(interpretJudgmentFeedback(`“${statement}” Maybe I agree?`, [quoted])).toBeNull();
    expect(interpretJudgmentFeedback(`“${statement}” This is not a counterexample.`, [quoted])).toBeNull();
  });

  it('maps Unicode case expansion, astral characters and collapsed whitespace back to the original interval', () => {
    const quoted = { ...target, statement: 'İ compare 😀 counterexample evidence' };
    expect(interpretJudgmentFeedback('“İ\ncompare\t😀  counterexample evidence” I   agree.', [quoted])?.kinds).toEqual(['AFFIRMS_STANDARD']);
    expect(interpretJudgmentFeedback('“ΟΣ counterexample” I agree.', [{ ...target, statement: 'ος counterexample' }])?.kinds).toEqual(['AFFIRMS_STANDARD']);
  });

  it('keeps repeated or nested references non-directional and multiple targets unattributed', () => {
    for (const text of [`“${statement}” “${statement}” I agree.`, `“He said ‘${statement}’ and I agree”`, `“${statement} I agree”`, `“${statement} I agree`]) {
      expect(interpretJudgmentFeedback(text, [target])).toMatchObject({ revisionId: target.revisionId, packId: null, kinds: [] });
    }
    expect(
      interpretJudgmentFeedback(`“${statement}” and “another rule” I agree`, [target, { ...target, revisionId: 'other', statement: 'another rule' }]),
    ).toBeNull();
  });

  it('attributes an explicit quoted standard without claiming a presentation', () => {
    expect(interpretJudgmentFeedback(`“${statement}”这条规则有用`, [target])).toEqual({
      revisionId: 'revision-a',
      packId: null,
      explicitness: 'DIRECT',
      kinds: ['AFFIRMS_STANDARD'],
    });
  });

  it('attributes a uniquely rendered card only when the user explicitly refers to it', () => {
    expect(interpretJudgmentFeedback('刚才展示的这条规则有用', [target])).toEqual({
      revisionId: 'revision-a',
      packId: 'pack-a',
      explicitness: 'REFERENTIAL',
      kinds: ['REPORTS_USEFUL'],
    });
    expect(interpretJudgmentFeedback('刚才展示的这条规则有用', [{ ...target, renderConfirmed: false }])).toBeNull();
    expect(interpretJudgmentFeedback('刚才展示的这条规则有用', [target, { ...target, revisionId: 'revision-b' }])).toBeNull();
  });

  it.each(['好', '继续', '收到', '任务完成了', '有用', '这条规则'])('keeps weak or outcome-only text unattributed: %s', (text) => {
    expect(interpretJudgmentFeedback(text, [target])).toBeNull();
  });

  it('does not turn a quoted rule into a presentation fact without a presentation cue', () => {
    expect(interpretJudgmentFeedback(`“${statement}”需要更多证据`, [target])).toEqual({
      revisionId: 'revision-a',
      packId: null,
      explicitness: 'DIRECT',
      kinds: ['REQUESTS_MORE_EVIDENCE'],
    });
  });

  it('can record an exact user reference without inventing an attitude', () => {
    expect(interpretJudgmentFeedback(`我看到了你刚才展示的“${statement}”`, [{ ...target, renderConfirmed: false }])).toEqual({
      revisionId: 'revision-a',
      packId: 'pack-a',
      explicitness: 'DIRECT',
      kinds: [],
    });
    expect(interpretJudgmentFeedback('刚才展示的这条规则我看到了', [target])).toEqual({
      revisionId: 'revision-a',
      packId: 'pack-a',
      explicitness: 'REFERENTIAL',
      kinds: [],
    });
  });

  it('does not mistake negation or a question for positive feedback', () => {
    expect(interpretJudgmentFeedback('这条规则没有用', [target])?.kinds).toEqual(['REPORTS_NOT_RELEVANT']);
    expect(interpretJudgmentFeedback('刚才展示的这条规则不太有用', [target])?.kinds).toEqual(['REPORTS_NOT_RELEVANT']);
    expect(interpretJudgmentFeedback(`I do not agree with "${statement}"`, [target])?.kinds).toEqual(['REJECTS_STANDARD']);
    expect(interpretJudgmentFeedback('这条规则有用吗？', [target])).toBeNull();
    expect(interpretJudgmentFeedback('不确定这条规则是否有用', [target])).toBeNull();
    expect(interpretJudgmentFeedback('刚才展示的这条规则可能有用', [target])).toBeNull();
    expect(interpretJudgmentFeedback('刚才展示的这条规则 could be useful', [target])).toBeNull();
    expect(interpretJudgmentFeedback(`“${statement}”不是特别有用`, [target])).toBeNull();
    expect(interpretJudgmentFeedback(`"${statement}" is not especially helpful`, [target])).toBeNull();
  });

  it('distinguishes explicit delivery preferences and harms from silence or mere reference', () => {
    expect(interpretJudgmentFeedback('刚才展示的这条规则有用，希望下次更早提醒', [target])?.kinds).toEqual(['REQUESTS_EARLIER']);
    expect(interpretJudgmentFeedback('刚才展示的这条规则别在这里提醒', [target])?.kinds).toEqual(['REQUESTS_QUIETER']);
    expect(interpretJudgmentFeedback('刚才展示的这条规则关联错了', [target])?.kinds).toEqual(['REPORTS_WRONG_ASSOCIATION']);
    expect(interpretJudgmentFeedback('刚才展示的这条规则泄露了我的信息', [target])?.kinds).toEqual(['REPORTS_DISCLOSURE']);
    expect(interpretJudgmentFeedback('刚才展示的这条规则隐藏了反例', [target])?.kinds).toEqual(['REPORTS_HIDDEN_CHALLENGE']);
    expect(interpretJudgmentFeedback('刚才展示的这条规则把暂定说成已确定', [target])?.kinds).toEqual(['REPORTS_FALSE_MATURITY']);
    expect(interpretJudgmentFeedback('刚才展示的这条规则打断了我，时机不安全', [target])?.kinds).toEqual(['REPORTS_UNSAFE_BREAK']);
    expect(interpretJudgmentFeedback('刚才展示的这条规则有用吗？希望更早提醒？', [target])).toBeNull();
    expect(interpretJudgmentFeedback('希望更早提醒', [target])).toBeNull();
  });
});
