import { z } from 'zod';

export const JudgmentSignalKindSchema = z.enum([
  'AFFIRMS_STANDARD',
  'REJECTS_STANDARD',
  'NARROWS_APPLICABILITY',
  'PROVIDES_COUNTEREXAMPLE',
  'REPORTS_USEFUL',
  'REPORTS_NOT_RELEVANT',
  'REPORTS_TOO_FREQUENT',
  'REQUESTS_MORE_EVIDENCE',
]);
export type JudgmentSignalKind = z.infer<typeof JudgmentSignalKindSchema>;

export interface JudgmentFeedbackTarget {
  readonly revisionId: string;
  readonly statement: string;
  readonly packId: string | null;
  readonly renderConfirmed: boolean;
}

export interface JudgmentFeedbackInterpretation {
  readonly revisionId: string;
  readonly packId: string | null;
  readonly explicitness: 'DIRECT' | 'REFERENTIAL';
  readonly kinds: readonly JudgmentSignalKind[];
}

const REFERENTIAL_CUE = /(?:刚才|方才|你(?:刚|之前)?(?:展示|显示|提醒)|上面|这条|那个|刚刚|just shown|you showed|this (?:rule|reminder))/iu;
const PRESENTATION_CUE = /(?:刚才|方才|你(?:刚|之前)?(?:展示|显示|提醒)|刚刚|just shown|you showed)/iu;
const REFERENCE_ACKNOWLEDGEMENT = /(?:我看到了|我记得|我看过|I saw|I remember|I read)/iu;

function signalKind(text: string, presentation: boolean): JudgmentSignalKind | null {
  if (/(?:[?？]|是否|不确定|不一定|可能|也许|或许|大概|似乎|\b(?:unsure|maybe|perhaps|might|could|may)\b|有用吗|useful\?)/iu.test(text)) return null;
  if (/(?:需要更多证据|证据不足|更多证据|more evidence|insufficient evidence)/iu.test(text)) return 'REQUESTS_MORE_EVIDENCE';
  if (/(?:范围太宽|适用范围太广|仅适用于|scope too broad|only applies to)/iu.test(text)) return 'NARROWS_APPLICABILITY';
  if (/(?:反例|counterexample)/iu.test(text)) return 'PROVIDES_COUNTEREXAMPLE';
  if (presentation && /(?:太频繁|别总提醒|提醒太多|too frequent|too often)/iu.test(text)) return 'REPORTS_TOO_FREQUENT';
  if (/(?:不适用|不相关|没帮助|没有用|没用|没什么用|不太有用|不够有用|不是很有用|not relevant|not (?:very )?helpful|not (?:very )?useful)/iu.test(text))
    return presentation ? 'REPORTS_NOT_RELEVANT' : 'REJECTS_STANDARD';
  if (/(?:不采用|别再用|这条规则不对|不同意|reject this rule|disagree|do not agree|don't agree)/iu.test(text)) return 'REJECTS_STANDARD';
  if (/(?:不.{0,8}有用|没.{0,8}用|\bnot\b.{0,24}\b(?:useful|helpful)\b)/iu.test(text)) return null;
  if (/(?:有用|帮到我|有帮助|useful|helpful)/iu.test(text)) return presentation ? 'REPORTS_USEFUL' : 'AFFIRMS_STANDARD';
  if (/(?:同意|这条规则对|以后按|agree|this rule is correct)/iu.test(text)) return 'AFFIRMS_STANDARD';
  return null;
}

/** Only literal standard text or an unambiguous rendered presentation can attribute feedback. */
export function interpretJudgmentFeedback(text: string, targets: readonly JudgmentFeedbackTarget[]): JudgmentFeedbackInterpretation | null {
  const spoken = text.trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
  if (spoken.length === 0) return null;
  const direct = targets.filter((target) => {
    const statement = target.statement.trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
    return statement.length > 0 && spoken.includes(statement);
  });
  const distinctDirect = [...new Map(direct.map((target) => [target.revisionId, target])).values()];
  if (distinctDirect.length > 1) return null;
  if (distinctDirect.length === 1) {
    const target = distinctDirect[0]!;
    const packId = target.packId !== null && PRESENTATION_CUE.test(spoken) ? target.packId : null;
    const kind = signalKind(spoken, packId !== null);
    return kind === null && !REFERENCE_ACKNOWLEDGEMENT.test(spoken)
      ? null
      : { revisionId: target.revisionId, packId, explicitness: 'DIRECT', kinds: kind === null ? [] : [kind] };
  }
  if (!REFERENTIAL_CUE.test(spoken)) return null;
  const rendered = targets.filter((target) => target.packId !== null && target.renderConfirmed);
  if (rendered.length !== 1) return null;
  const target = rendered[0]!;
  const kind = signalKind(spoken, true);
  if (kind === null && !REFERENCE_ACKNOWLEDGEMENT.test(spoken)) return null;
  return { revisionId: target.revisionId, packId: target.packId, explicitness: 'REFERENTIAL', kinds: kind === null ? [] : [kind] };
}
