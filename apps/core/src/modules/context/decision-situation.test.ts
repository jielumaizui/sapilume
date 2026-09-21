import { describe, expect, it } from 'vitest';
import { interpretDecisionSituation } from './decision-situation.js';

describe('DecisionSituation', () => {
  it('recognizes an explicit choice with one exact subject and cue span', () => {
    const text = '我应该选择本地方案还是云端方案？';
    const situation = interpretDecisionSituation(text);

    expect(situation).toMatchObject({ kind: 'DECISION', gateResult: 'ELIGIBLE_EXPLICIT', subject: '本地方案还是云端方案' });
    expect(situation.cueSpans).toEqual([{ start: 3, end: 5, text: '选择' }]);
  });

  it('does not interpret a request to translate a choice sentence as a decision', () => {
    const situation = interpretDecisionSituation('请翻译“我应该选择本地方案还是云端方案？”');

    expect(situation.gateResult).toBe('INELIGIBLE');
    expect(situation.exclusionReasons).toContain('TRANSFORMATION_REQUEST');
  });

  it('recognizes a bounded trade-off subject rather than treating the whole task as a subject', () => {
    const situation = interpretDecisionSituation('在选购电脑时如何权衡性能和价格？');

    expect(situation).toMatchObject({ kind: 'DECISION', gateResult: 'ELIGIBLE_EXPLICIT', subject: '选购电脑' });
    expect(situation.cueSpans).toEqual([{ start: 8, end: 10, text: '权衡' }]);
  });

  it('recognizes one explicit review without treating a fact question as review', () => {
    expect(interpretDecisionSituation('请复核是否继续采用本地方案？')).toMatchObject({
      kind: 'REVIEW',
      gateResult: 'ELIGIBLE_EXPLICIT',
      subject: '继续采用本地方案',
    });
    expect(interpretDecisionSituation('本地方案是什么？').gateResult).toBe('INELIGIBLE');
  });

  it.each([
    ['请执行代码，选择本地方案还是云端方案', 'CODE_OR_ACTION_REQUEST'],
    ['请停止运行，再选择本地方案还是云端方案', 'CONTROL_REQUEST'],
    ['请删除数据，再选择本地方案还是云端方案', 'CONTROL_REQUEST'],
    ['请撤销授权，再选择本地方案还是云端方案', 'CONTROL_REQUEST'],
    ['请恢复备份，再选择本地方案还是云端方案', 'CONTROL_REQUEST'],
    ['你好，我应该选择本地方案还是云端方案？', 'CHITCHAT'],
  ])('excludes %s before opening the judgment lane', (input, reason) => {
    const situation = interpretDecisionSituation(input);
    expect(situation.gateResult).toBe('INELIGIBLE');
    expect(situation.exclusionReasons).toContain(reason);
  });

  it.each(['选择本地还是云端？另外选择同步还是异步？', '选择本地还是云端还是混合？', 'Should I choose A or B or C?'])(
    'rejects multiple decision subjects or alternatives in %s',
    (input) => {
      const situation = interpretDecisionSituation(input);
      expect(situation.gateResult).toBe('INELIGIBLE');
      expect(situation.exclusionReasons).toContain('MULTIPLE_SUBJECTS');
    },
  );

  it('keeps the receipt content-free', () => {
    const input = '我应该选择本地方案还是云端方案？';
    const situation = interpretDecisionSituation(input);
    expect(situation.inputDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify({ ...situation, subject: undefined, cueSpans: undefined })).not.toContain(input);
  });

  it('recognizes an explicit English choice with one exact cue', () => {
    const situation = interpretDecisionSituation('Should I choose a production dependency A or B?');
    expect(situation).toMatchObject({ kind: 'DECISION', gateResult: 'ELIGIBLE_EXPLICIT', subject: 'a production dependency A or B' });
    expect(situation.cueSpans).toEqual([{ start: 9, end: 15, text: 'choose' }]);
  });

  it('accepts short but unambiguous alternatives', () => {
    expect(interpretDecisionSituation('Should I choose A or B?')).toMatchObject({
      kind: 'DECISION',
      gateResult: 'ELIGIBLE_EXPLICIT',
      subject: 'A or B',
    });
  });
});
