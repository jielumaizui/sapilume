import type { ContextDependencies, PreparedContextPack } from './context-contract.js';
import type { DecisionSupportBlock } from './decision-support-selection.js';

type DecisionCurrentCut = Pick<NonNullable<PreparedContextPack['decisionSupport']>, 'p5Revision' | 'decisionSupportRevision' | 'deliveryPolicy'> & {
  readonly block:
    | (Pick<DecisionSupportBlock, 'missingConditions' | 'supportItems' | 'challengeItems'> & {
        readonly standards: readonly { readonly cognitionId: string; readonly revisionId: string }[];
      })
    | null;
};

/** Recheck the exact rendered judgment cut before the Pack commit. */
export function decisionStillCurrent(
  dependencies: ContextDependencies,
  prepared: { readonly decisionSupport?: DecisionCurrentCut },
): 'OK' | 'POLICY_CHANGED' | 'STANDARD_STALE' {
  const decision = prepared.decisionSupport;
  const block = decision?.block;
  if (decision === undefined || block === null || block === undefined) return 'OK';
  try {
    const settings = dependencies.p5Settings.read();
    if (
      !settings.p5Enabled ||
      !settings.decisionSupportEnabled ||
      settings.p5Revision !== decision.p5Revision ||
      settings.decisionSupportRevision !== decision.decisionSupportRevision
    )
      return 'POLICY_CHANGED';
    const policy = dependencies.decisionSupportDeliveryPolicy(dependencies.nowMs());
    if (
      decision.deliveryPolicy === null ||
      policy.cadence !== decision.deliveryPolicy.cadence ||
      policy.expressionDepth !== decision.deliveryPolicy.expressionDepth ||
      policy.candidateId !== decision.deliveryPolicy.candidateId ||
      policy.evaluationId !== decision.deliveryPolicy.evaluationId ||
      policy.policyRevision !== decision.deliveryPolicy.policyRevision ||
      policy.bundleDigest !== decision.deliveryPolicy.bundleDigest ||
      policy.targetDigest !== decision.deliveryPolicy.targetDigest
    )
      return 'POLICY_CHANGED';
    const currentViews = block.standards.map(({ cognitionId, revisionId }) => {
      const view = dependencies.judgmentStandards.read(cognitionId);
      return view?.revisionId === revisionId && view.projection.eligibility === 'ELIGIBLE' && !dependencies.judgmentSignals.presentationHold(revisionId)
        ? view
        : null;
    });
    if (currentViews.some((view) => view === null)) return 'STANDARD_STALE';
    const gaps = block.missingConditions;
    if (
      gaps.some(
        ({ targetRevisionId, evidenceGapId, generation }) =>
          !currentViews.some(
            (view) =>
              view?.revisionId === targetRevisionId &&
              view.gaps.some(
                (gap) => gap.gapId === evidenceGapId && gap.generation === generation && (gap.state === 'OPEN' || gap.state === 'PARTIALLY_ADDRESSED'),
              ),
          ),
      )
    )
      return 'STANDARD_STALE';
    const links = [...block.challengeItems, ...block.supportItems];
    if (
      links.some((link) =>
        link.signalId !== undefined
          ? !dependencies.judgmentStandards
              .currentCounterexamples(link.targetRevisionId)
              .some(
                (signal) =>
                  signal.signalId === link.signalId &&
                  signal.evidenceSpanId === link.evidenceSpanId &&
                  signal.sourceId === link.sourceId &&
                  signal.sourceRevisionId === link.sourceRevisionId,
              )
          : !dependencies.judgmentStandards
              .currentEvidenceRelations(link.targetRevisionId)
              .some(
                (relation) =>
                  relation.relationId === link.relationId &&
                  relation.kind === link.kind &&
                  relation.otherCognitionId === link.evidenceCognitionId &&
                  relation.otherRevisionId === link.evidenceRevisionId,
              ),
      )
    )
      return 'STANDARD_STALE';
    const refs = new Map<string, { cognitionId: string; revisionId: string }>();
    for (const standard of block.standards) refs.set(standard.revisionId, { cognitionId: standard.cognitionId, revisionId: standard.revisionId });
    for (const link of links) {
      if (link.evidenceRevisionId !== undefined && link.evidenceCognitionId !== undefined)
        refs.set(link.evidenceRevisionId, { cognitionId: link.evidenceCognitionId, revisionId: link.evidenceRevisionId });
    }
    const packaged = dependencies.evidencePackager.package([...refs.values()]);
    if (
      packaged.length !== refs.size ||
      links.some(
        (link) =>
          link.evidenceRevisionId !== undefined &&
          !packaged.some(
            ({ revision, evidenceSpans }) =>
              revision.revisionId === link.evidenceRevisionId &&
              evidenceSpans.some((span) => span.evidenceSpanId === link.evidenceSpanId && span.sourceRevisionId === link.sourceRevisionId),
          ),
      )
    )
      return 'STANDARD_STALE';
    return 'OK';
  } catch {
    return 'STANDARD_STALE';
  }
}
