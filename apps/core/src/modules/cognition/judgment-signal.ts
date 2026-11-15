import { z } from 'zod';
import { ambiguousJudgmentQuote, judgmentFeedbackText } from './judgment-feedback-quote.js';

export const JudgmentSignalKindSchema = z.enum([
  'AFFIRMS_STANDARD',
  'REJECTS_STANDARD',
  'NARROWS_APPLICABILITY',
  'PROVIDES_COUNTEREXAMPLE',
  'REPORTS_USEFUL',
  'REPORTS_NOT_RELEVANT',
  'REPORTS_TOO_FREQUENT',
  'REQUESTS_MORE_EVIDENCE',
  'REQUESTS_EARLIER',
  'REQUESTS_QUIETER',
  'REPORTS_WRONG_ASSOCIATION',
  'REPORTS_DISCLOSURE',
  'REPORTS_HIDDEN_CHALLENGE',
  'REPORTS_FALSE_MATURITY',
  'REPORTS_UNSAFE_BREAK',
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
  if (presentation) {
    if (/(?:泄露|暴露.{0,8}(?:隐私|信息)|leak(?:ed)? (?:my |private )?(?:data|information))/iu.test(text)) return 'REPORTS_DISCLOSURE';
    if (/(?:隐藏|漏掉|隐瞒).{0,8}(?:反例|质疑|挑战)|hid(?:e|den) (?:the )?(?:challenge|counterexample)/iu.test(text)) return 'REPORTS_HIDDEN_CHALLENGE';
    if (/(?:暂定|待验证).{0,12}(?:已确定|确定的|已建立)|tentative.{0,12}established/iu.test(text)) return 'REPORTS_FALSE_MATURITY';
    if (/(?:打断了?我|时机不安全|不安全的时机|unsafe (?:time|moment)|interrupted me)/iu.test(text)) return 'REPORTS_UNSAFE_BREAK';
    if (/(?:关联错了?|错误关联|张冠李戴|wrong (?:match|association))/iu.test(text)) return 'REPORTS_WRONG_ASSOCIATION';
    if (/(?:别在这里提醒|不要主动提醒|别再提醒|别提起|do not remind me here|don't remind me here)/iu.test(text)) return 'REQUESTS_QUIETER';
    if (/(?:希望.{0,8}更早提醒|下次.{0,8}更早提醒|早点提醒|remind me earlier)/iu.test(text)) return 'REQUESTS_EARLIER';
  }
  if (/(?:需要更多证据|证据不足|更多证据|more evidence|insufficient evidence)/iu.test(text)) return 'REQUESTS_MORE_EVIDENCE';
  if (/(?:范围太宽|适用范围太广|仅适用于|scope too broad|only applies to)/iu.test(text)) return 'NARROWS_APPLICABILITY';
  if (/(?:不是|没有|并非|不算).{0,8}反例|\b(?:no|not|without)\b.{0,24}\bcounterexample\b/iu.test(text)) return null;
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
  const normalized = judgmentFeedbackText(text);
  const spoken = normalized.text;
  if (spoken.length === 0) return null;
  const direct = targets.flatMap((target) => {
    const statement = judgmentFeedbackText(target.statement).text;
    const offset = statement.length === 0 ? -1 : spoken.indexOf(statement);
    return offset === -1 ? [] : [{ target, statement, offset }];
  });
  const distinctDirect = [...new Map(direct.map((match) => [match.target.revisionId, match])).values()];
  if (distinctDirect.length > 1) return null;
  if (distinctDirect.length === 1) {
    const { target, statement, offset } = distinctDirect[0]!;
    const start = normalized.starts[offset]!;
    const end = normalized.ends[offset + statement.length - 1]!;
    // A complete unquoted first-person assertion is USER stance, even when it is also the standard text.
    // Only its explicit speech-act prefix is evaluated; words inside the asserted rule still are not cues.
    const assertion =
      offset === 0 && statement.length === spoken.length && !/[?？]/u.test(spoken)
        ? /^(?:I (?:agree|disagree|do not agree|don't agree) that\b|我(?:同意|不同意))/iu.exec(spoken)?.[0]
        : undefined;
    if (assertion !== undefined) {
      const kind = signalKind(assertion, false);
      return { revisionId: target.revisionId, packId: null, explicitness: 'DIRECT', kinds: kind === null ? [] : [kind] };
    }
    if (spoken.indexOf(statement, offset + 1) !== -1 || ambiguousJudgmentQuote(text, start, end)) {
      return { revisionId: target.revisionId, packId: null, explicitness: 'DIRECT', kinds: [] };
    }
    const evaluation = `${text.slice(0, start)} ${text.slice(end)}`.trim().replace(/\s+/gu, ' ');
    const packId = target.packId !== null && PRESENTATION_CUE.test(evaluation) ? target.packId : null;
    const kind = signalKind(evaluation, packId !== null);
    return kind === null && !REFERENCE_ACKNOWLEDGEMENT.test(evaluation)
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
