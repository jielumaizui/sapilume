import type { ContextDependencies, ContextPackItem, ContextPackSnapshot } from './context-contract.js';
import { decisionStillCurrent } from './context-decision-current.js';

export function readCurrentFrozenContext(
  dependencies: ContextDependencies,
  input: { readonly runId: string; readonly nativeTurnId: string; readonly packIdentity: string },
  evidenceStillCurrent: (items: readonly ContextPackItem[]) => boolean,
): ContextPackSnapshot | null {
  return dependencies.repository.transact(() => {
    const snapshot = dependencies.repository.readFrozen(input);
    if (snapshot === null) return null;
    const packId = dependencies.repository.packIdForIdentity(input.packIdentity, input.runId);
    if (packId === null) return null;
    const explanation = dependencies.repository.readExplanation(packId);
    if (explanation === null || explanation.evidenceAnswer.kind === 'UNAVAILABLE_HISTORICAL') return null;
    const items = explanation.decisions.flatMap(({ item }) => (item === null ? [] : [item]));
    if (!evidenceStillCurrent(items) || !dependencies.evidenceAnswer.isCurrent(explanation.evidenceAnswer, snapshot.policyPayloadDigest)) return null;
    const decision = explanation.decisionSupport;
    if (decision?.block !== null && decision !== undefined) {
      const frame = decision.frame;
      if (
        decisionStillCurrent(dependencies, {
          decisionSupport: {
            p5Revision: frame.p5Revision,
            decisionSupportRevision: frame.decisionSupportRevision,
            deliveryPolicy: frame.deliveryPolicy ?? null,
            block: {
              standards: frame.standards,
              missingConditions: frame.missingConditions,
              supportItems: frame.supportItems,
              challengeItems: frame.challengeItems,
            },
          },
        }) !== 'OK'
      )
        return null;
    }
    return snapshot;
  });
}
