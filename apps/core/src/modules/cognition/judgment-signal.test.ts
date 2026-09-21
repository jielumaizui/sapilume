import { describe, expect, it } from 'vitest';
import { interpretJudgmentFeedback } from './judgment-signal.js';

const statement = '选择生产依赖时必须检查维护历史和退出成本';
const target = { revisionId: 'revision-a', statement, packId: 'pack-a', renderConfirmed: true };

describe('exact judgment feedback interpretation', () => {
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
});
