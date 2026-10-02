import type { EvidenceGapRecord } from '../modules/cognition/evidence-gap-contract.js';
import type { ExternalEvidenceQueryPlan } from '../modules/cognition/external-evidence-query-plan.js';
import { validatePublicEvidenceQuestion } from '../modules/cognition/external-evidence-query-plan.js';
import { publicEvidenceQueryQuestion, type PublicEvidenceQueryAcceptance } from '../modules/cognition/public-evidence-query.js';
import type { ExternalSearchAuthorization, PublicEvidenceSpanRef } from '../modules/data-lifecycle/external-search-authorization.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { EvidenceSpanView } from '../modules/source-evidence/source-evidence-contract.js';
import type { AutonomyPolicy } from '../modules/user-control/autonomy-policy.js';

export function assertPublicSpanDeclarations(sourceEvidence: SourceEvidence, refs: readonly PublicEvidenceSpanRef[]): void {
  if (refs.length === 0) return;
  const spans = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: refs.map((ref) => ref.evidenceSpanId) }).spans;
  if (
    refs.some((ref) => {
      const span = spans.find((item) => item.evidenceSpanId === ref.evidenceSpanId);
      return span?.sourceRevisionId !== ref.sourceRevisionId || span.quoteSha256 !== ref.quoteSha256 || !span.eligibleForCognition;
    })
  )
    throw new Error('PUBLIC_SEARCH_DECLARATION_STALE');
}

/** Reads the current UC choice and SE quotes; no publicness can be assigned by a model. */
export class PublicEvidenceQueryPolicy {
  constructor(
    private readonly dependencies: {
      readonly sourceEvidence: SourceEvidence;
      readonly autonomy: AutonomyPolicy;
      readonly authorization: () => ExternalSearchAuthorization | null;
      readonly basisRefs: (gap: EvidenceGapRecord) => readonly { readonly sourceRevisionId: string; readonly evidenceSpanId: string }[];
    },
  ) {}

  create(gap: EvidenceGapRecord): { readonly acceptance: PublicEvidenceQueryAcceptance; readonly publicQuestion: string } | null {
    const authorization = this.dependencies.authorization();
    if (authorization === null || !this.selected(authorization)) return null;
    const refs = this.dependencies.basisRefs(gap);
    const spans = this.publicSpans(refs, authorization);
    if (spans === null || spans.length === 0) return null;
    const terms: PublicEvidenceQueryAcceptance['terms'] = [];
    const seen = new Set<string>();
    let characters = 0;
    for (const span of spans) {
      for (const match of span.quote.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_.+-]*/gu)) {
        const text = match[0];
        if (text.length < 2 || text.length > 40 || seen.has(text.toLocaleLowerCase('en'))) continue;
        if (terms.length === 12 || characters + text.length + (terms.length > 0 ? 1 : 0) > 160) break;
        seen.add(text.toLocaleLowerCase('en'));
        terms.push({ evidenceSpanId: span.evidenceSpanId, startCharacter: match.index, endCharacter: match.index + text.length, text });
        characters += text.length + (terms.length > 1 ? 1 : 0);
      }
    }
    const acceptance: PublicEvidenceQueryAcceptance = {
      mode: 'PUBLIC_ENVELOPE',
      authorizationId: authorization.authorizationId,
      authorizationGeneration: authorization.generation,
      authorizationScopeDigest: authorization.scopeDigest,
      basis: spans.map((span) => ({
        evidenceSpanId: span.evidenceSpanId,
        sourceRevisionId: span.sourceRevisionId,
        quoteSha256: span.quoteSha256,
      })),
      terms,
    };
    // Leave room for both rounds within the original protected plan's 8 KiB limit.
    if (Buffer.byteLength(JSON.stringify(acceptance), 'utf8') > 4096) return null;
    try {
      return { acceptance, publicQuestion: validatePublicEvidenceQuestion(publicEvidenceQueryQuestion(acceptance, 1)) };
    } catch {
      return null;
    }
  }

  current(plan: ExternalEvidenceQueryPlan, gap: EvidenceGapRecord): boolean {
    const acceptance = plan.acceptance;
    if (acceptance?.mode !== 'PUBLIC_ENVELOPE') return true;
    const authorization = this.dependencies.authorization();
    if (
      authorization === null ||
      !this.selected(authorization) ||
      authorization.authorizationId !== acceptance.authorizationId ||
      authorization.generation !== acceptance.authorizationGeneration ||
      authorization.scopeDigest !== acceptance.authorizationScopeDigest
    )
      return false;
    const originalRefs = this.dependencies.basisRefs(gap);
    if (originalRefs.length === 0) return false;
    if (originalRefs.some((ref) => !acceptance.basis.some((basis) => basis.evidenceSpanId === ref.evidenceSpanId))) return false;
    const spans = this.publicSpans(acceptance.basis, authorization);
    return (
      spans !== null &&
      acceptance.terms.every((term) => {
        const span = spans.find((item) => item.evidenceSpanId === term.evidenceSpanId);
        return span?.quote.slice(term.startCharacter, term.endCharacter) === term.text;
      })
    );
  }

  private selected(authorization: ExternalSearchAuthorization): boolean {
    const policy = this.dependencies.autonomy.readEffective();
    const chosen = policy.envelope?.publicSearchAuthorization;
    return (
      policy.mode !== 'ARRANGE_ONLY' &&
      authorization.state === 'ACTIVE' &&
      authorization.scope.publicInputPolicy !== undefined &&
      (authorization.scope.validUntilMs === null || authorization.scope.validUntilMs > Date.now()) &&
      chosen?.authorizationId === authorization.authorizationId &&
      chosen.generation === authorization.generation
    );
  }

  private publicSpans(
    refs: readonly { readonly sourceRevisionId: string; readonly evidenceSpanId: string; readonly quoteSha256?: string }[],
    authorization: ExternalSearchAuthorization,
  ): readonly EvidenceSpanView[] | null {
    if (refs.length === 0 || refs.length > 128) return null;
    const spans = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'EXPLICIT_COMMAND',
      evidenceSpanIds: [...new Set(refs.map((ref) => ref.evidenceSpanId))],
    }).spans;
    const policy = authorization.scope.publicInputPolicy;
    const sourceScope = this.dependencies.autonomy.readEffective().envelope?.sourceScope;
    for (const ref of refs) {
      const span = spans.find((item) => item.evidenceSpanId === ref.evidenceSpanId);
      if (
        span?.sourceRevisionId !== ref.sourceRevisionId ||
        !span.eligibleForCognition ||
        (ref.quoteSha256 !== undefined && ref.quoteSha256 !== span.quoteSha256) ||
        (sourceScope?.kind === 'SOURCE_SET' && !sourceScope.sourceIds.includes(span.sourceId))
      )
        return null;
      const source = this.dependencies.sourceEvidence.inspectSource(span.sourceId, { limit: 1 })?.source;
      const declared = policy?.declaredPublicSpans.some(
        (item) => item.evidenceSpanId === span.evidenceSpanId && item.sourceRevisionId === span.sourceRevisionId && item.quoteSha256 === span.quoteSha256,
      );
      if (source?.lifecycleState !== 'ACTIVE' || !(declared || (source.sourceKind === 'WEB' && policy?.allowAdmittedWeb))) return null;
    }
    return spans;
  }
}
