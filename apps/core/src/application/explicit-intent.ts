/**
 * Hook explicit-intent detection (F1-06): a captured user prompt whose text
 * opens with an explicit cognition imperative becomes a HOOK-channel explicit
 * command through the one Cognition.submit — never a separate pipeline and
 * never an automatic write. The patterns are deliberately conservative
 * anchored imperatives; anything ambiguous simply stays plain conversation.
 */

export interface DetectedExplicitIntent {
  readonly kind: 'REMEMBER' | 'DISTILL';
}

const REMEMBER_PATTERNS = [
  /^(?:please\s+)?remember(?:\s+this|\s+that|\s*:|\s+)/i,
  /^(?:please\s+)?keep\s+in\s+mind[\s:]/i,
  /^记住[，,：:\s]/,
  /^请记住/,
  /^帮我记住/,
  /^记下[，,：:\s]/,
] as const;

const DISTILL_PATTERNS = [
  /^(?:please\s+)?distill[\s:]/i,
  /^(?:please\s+)?summari[sz]e\s+(?:this|these|the)\b/i,
  /^(?:please\s+)?extract\s+(?:the\s+)?(?:key|main|decision)/i,
  /^提炼/,
  /^请提炼/,
  /^总结[成出下，,：:\s]/,
  /^归纳[，,：:\s]/,
] as const;

/**
 * The intent of one captured user prompt, or null when it is plain
 * conversation. Detection never throws and never blocks capture.
 */
export function detectExplicitCognitionIntent(promptText: string): DetectedExplicitIntent | null {
  const text = promptText.trim();
  if (text.length === 0) {
    return null;
  }
  if (REMEMBER_PATTERNS.some((pattern) => pattern.test(text))) {
    return { kind: 'REMEMBER' };
  }
  if (DISTILL_PATTERNS.some((pattern) => pattern.test(text))) {
    return { kind: 'DISTILL' };
  }
  return null;
}
