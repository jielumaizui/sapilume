import { createHash } from 'node:crypto';
import { DECISION_SITUATION_INTERPRETER_VERSION } from './decision-support-versions.js';

export interface DecisionSituation {
  readonly kind: 'DECISION' | 'REVIEW' | 'NONE';
  readonly subject: string | null;
  readonly gateResult: 'ELIGIBLE_EXPLICIT' | 'INELIGIBLE';
  readonly cueSpans: readonly { readonly start: number; readonly end: number; readonly text: string }[];
  readonly exclusionReasons: readonly string[];
  readonly inputDigest: string;
  readonly interpreterVersion: typeof DECISION_SITUATION_INTERPRETER_VERSION;
}

export function interpretDecisionSituation(taskText: string): DecisionSituation {
  const inputDigest = createHash('sha256').update(taskText, 'utf8').digest('hex');
  const base = { inputDigest, interpreterVersion: DECISION_SITUATION_INTERPRETER_VERSION } as const;
  const reject = (reason: string): DecisionSituation => ({
    ...base,
    kind: 'NONE',
    subject: null,
    gateResult: 'INELIGIBLE',
    cueSpans: [],
    exclusionReasons: [reason],
  });
  const exclusions = [
    ['TRANSFORMATION_REQUEST', /(?:翻译|改写|润色|translate|rewrite)/iu],
    ['CONTROL_REQUEST', /(?:停止运行|删除数据|撤销授权|恢复备份|\b(?:stop|delete|revoke|restore)\b)/iu],
    ['CODE_OR_ACTION_REQUEST', /(?:执行代码|运行代码|\b(?:execute|run)\s+(?:code|script)\b)/iu],
    ['CHITCHAT', /^(?:你好|嗨|hello|hi)[，,!！\s]/iu],
  ] as const;
  for (const [reason, pattern] of exclusions) if (pattern.test(taskText)) return reject(reason);

  const cues: Array<{ kind: 'DECISION' | 'REVIEW'; subject: string; start: number; text: string }> = [];
  for (const match of taskText.matchAll(/选择([^？?。\n]{1,128}?还是[^？?。\n]{1,128})(?:[？?。]|$)/gu)) {
    cues.push({ kind: 'DECISION', subject: match[1]!.trim(), start: match.index, text: '选择' });
  }
  for (const match of taskText.matchAll(/在([^，,。？?\n]{2,80}?)时(?:如何|怎么)权衡/gu)) {
    cues.push({ kind: 'DECISION', subject: match[1]!.trim(), start: match.index + match[0].length - 2, text: '权衡' });
  }
  for (const match of taskText.matchAll(/复核是否([^？?。\n]{2,128})(?:[？?。]|$)/gu)) {
    cues.push({ kind: 'REVIEW', subject: match[1]!.trim(), start: match.index, text: '复核' });
  }
  for (const match of taskText.matchAll(/\bchoose\s+([^?!.\n]{1,128}?\s+or\s+[^?!.\n]{1,128})(?:[?!.]|$)/giu)) {
    cues.push({ kind: 'DECISION', subject: match[1]!.trim(), start: match.index, text: taskText.slice(match.index, match.index + 6) });
  }
  if (cues.length > 1) return reject('MULTIPLE_SUBJECTS');
  const cue = cues[0];
  if (cue === undefined || cue.subject.length < 2 || cue.subject.length > 128) return reject('NO_EXPLICIT_DECISION');
  if ((cue.subject.match(/还是|\bor\b/giu)?.length ?? 0) > 1) return reject('MULTIPLE_SUBJECTS');
  return {
    ...base,
    kind: cue.kind,
    subject: cue.subject,
    gateResult: 'ELIGIBLE_EXPLICIT',
    cueSpans: [{ start: cue.start, end: cue.start + cue.text.length, text: cue.text }],
    exclusionReasons: [],
  };
}
