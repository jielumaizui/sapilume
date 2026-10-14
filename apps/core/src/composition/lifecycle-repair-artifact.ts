import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import type { ExternalAssetRefresh } from './external-asset-refresh.js';
import type { ActivePair, InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { buildLifecycleActionPlan, credentialPresenceState, lifecycleStateBytes } from './lifecycle-action-plan.js';
import { lifecycleArtifactEntry, lifecycleArtifactEntryRef, scj1Bytes } from './lifecycle-artifact-entry.js';
import type { LifecycleExternalEffect, LifecycleExternalEffectRefresh } from './lifecycle-external-effects.js';
import {
  discoverLifecycleOperationArtifact,
  publishLifecycleOperationArtifact,
  readLifecycleActionPlan,
  readLifecycleOperationFacts,
} from './lifecycle-operation-artifact.js';

type RepairOperation = Extract<NonNullable<InstallationLifecyclePayload['coordinatorPayload']['currentOperation']>, { kind: 'REPAIR' }>;
type RepairScope = RepairOperation['phasePayload']['repairScope'][number];
type Artifact = NonNullable<RepairOperation['phasePayload']['operationArtifact']>;
type StateRef = Readonly<{ storeRevision: number; stateSha256: string }>;

const invalid = (detail: string): Error => new Error(`LIFECYCLE_REPAIR_ARTIFACT_INVALID: ${detail}`);
const scj1 = (value: unknown): Buffer => scj1Bytes(value, invalid);

export interface RepairArtifactPlan {
  readonly operationId: string;
  readonly repairScope: readonly RepairScope[];
  readonly expectedPair: ActivePair;
  readonly beforeStateRef: StateRef;
  readonly expectedStateRef: StateRef;
  readonly serviceId: string;
  readonly serviceDefinition: Uint8Array;
  readonly serviceWasPresent: boolean;
  readonly externalEffects: readonly LifecycleExternalEffect[];
  readonly effectReplacements?: readonly LifecycleExternalEffectRefresh[];
  readonly assetRefresh?: ExternalAssetRefresh | null;
  readonly credentialRefsToCreate: readonly Readonly<{ service: string; account: string }>[];
  readonly credentialRefsToRepair: readonly Readonly<{ service: string; account: string }>[];
}

function planEntries(plan: RepairArtifactPlan) {
  const actions = buildLifecycleActionPlan('action-plan.scj1', [
    {
      ownerKind: 'SERVICE',
      actionKind: plan.serviceWasPresent ? 'REPLACE' : 'CREATE',
      objectRef: plan.serviceId,
      ...(plan.serviceWasPresent ? { before: lifecycleStateBytes(plan.serviceDefinition) } : {}),
      after: lifecycleStateBytes(plan.serviceDefinition),
    },
    ...(plan.assetRefresh == null
      ? []
      : [
          {
            ownerKind: 'EXTERNAL_ASSET' as const,
            actionKind: 'REPLACE' as const,
            objectRef: plan.assetRefresh.before.root,
            before: lifecycleStateBytes(scj1({ descriptor: plan.assetRefresh.before, inventory: plan.assetRefresh.beforeInventory })),
            after: lifecycleStateBytes(scj1({ descriptor: plan.assetRefresh.after, inventory: plan.assetRefresh.afterInventory })),
          },
        ]),
    ...plan.externalEffects.map((effect) => {
      const replacement = plan.effectReplacements?.find(({ after }) => after.kind === effect.kind);
      return {
        ownerKind: 'EXTERNAL_EFFECT' as const,
        actionKind: replacement === undefined ? ('REGISTER' as const) : ('REPLACE' as const),
        objectRef: effect.objectRef,
        ...(replacement === undefined ? {} : { before: lifecycleStateBytes(scj1({ effect: replacement.before, state: replacement.beforeState })) }),
        after: lifecycleStateBytes(scj1(effect)),
      };
    }),
    ...plan.credentialRefsToCreate.map(({ service, account }) => ({
      ownerKind: 'CREDENTIAL' as const,
      actionKind: 'CREATE' as const,
      objectRef: `${service}\u0000${account}`,
      after: credentialPresenceState(service, account, 'PRESENT'),
    })),
    ...plan.credentialRefsToRepair.map(({ service, account }) => ({
      ownerKind: 'CREDENTIAL' as const,
      actionKind: 'REPLACE' as const,
      objectRef: `${service}\u0000${account}`,
      before: credentialPresenceState(service, account, 'PRESENT'),
      after: credentialPresenceState(service, account, 'PRESENT'),
    })),
  ]);
  const facts = lifecycleArtifactEntry(
    'facts.scj1',
    'REPAIR_FACTS_V1',
    scj1({
      schema: 'REPAIR_FACTS_V1',
      operationId: plan.operationId,
      repairScope: plan.repairScope,
      expectedPair: plan.expectedPair,
      beforeStateRef: plan.beforeStateRef,
      expectedStateRef: plan.expectedStateRef,
      actionPlanRef: lifecycleArtifactEntryRef(actions.plan),
    }),
  );
  return { facts, actions };
}

export function publishRepairOperationArtifact(input: {
  readonly operationsRoot: string;
  readonly platform: 'darwin' | 'win32';
  readonly plan: RepairArtifactPlan;
}): Artifact {
  const entries = planEntries(input.plan);
  return publishLifecycleOperationArtifact({
    operationId: input.plan.operationId,
    kind: 'REPAIR',
    operationsRoot: input.operationsRoot,
    entries: [entries.facts, entries.actions.plan, ...entries.actions.states],
    platform: input.platform,
  });
}

export function discoverRepairOperationArtifact(input: {
  readonly operationsRoot: string;
  readonly platform: 'darwin' | 'win32';
  readonly operationId: string;
}): Artifact | null {
  return discoverLifecycleOperationArtifact({ ...input, kind: 'REPAIR' });
}

/** Reopens the artifact and rejects any plan that is not the frozen native denominator. */
export function readRepairOperationArtifact(input: {
  readonly descriptor: Artifact;
  readonly operationsRoot: string;
  readonly plan: RepairArtifactPlan;
}): void {
  const facts = readLifecycleOperationFacts({
    descriptor: input.descriptor,
    operationId: input.plan.operationId,
    kind: 'REPAIR',
    operationsRoot: input.operationsRoot,
  });
  const expectedFacts = {
    schema: 'REPAIR_FACTS_V1',
    operationId: input.plan.operationId,
    repairScope: input.plan.repairScope,
    expectedPair: input.plan.expectedPair,
    beforeStateRef: input.plan.beforeStateRef,
    expectedStateRef: input.plan.expectedStateRef,
  };
  const { actionPlanRef: _actionPlanRef, ...actualFacts } = facts;
  if (canonicalJsonScj1(actualFacts, invalid) !== canonicalJsonScj1(expectedFacts, invalid)) {
    throw invalid('repair facts differ from the current canonical plan');
  }
  const expected = planEntries(input.plan).actions;
  const actual = readLifecycleActionPlan({
    descriptor: input.descriptor,
    operationId: input.plan.operationId,
    kind: 'REPAIR',
    operationsRoot: input.operationsRoot,
    planRef: facts['actionPlanRef'],
  });
  const normalize = (
    actions: readonly {
      ordinal: number;
      ownerKind: string;
      actionKind: string;
      objectRef: string;
      before: Uint8Array | null;
      after: Uint8Array | null;
    }[],
  ) =>
    actions.map((action) => ({
      ...action,
      before: action.before === null ? null : Buffer.from(action.before).toString('base64'),
      after: action.after === null ? null : Buffer.from(action.after).toString('base64'),
    }));
  const expectedPlan = parseCanonicalJsonScj1(Buffer.from(expected.plan.content).toString('utf8'), invalid) as {
    actions: Array<{ ordinal: number; ownerKind: string; actionKind: string; objectRef: string }>;
  };
  const expectedActions = expectedPlan.actions.map((action) => {
    const state = (name: 'before' | 'after') =>
      expected.states.find(({ path }) => path === `action-states/${String(action.ordinal).padStart(3, '0')}/${name}.bin`)?.content ?? null;
    return { ...action, before: state('before'), after: state('after') };
  });
  if (canonicalJsonScj1(normalize(actual), invalid) !== canonicalJsonScj1(normalize(expectedActions), invalid)) {
    throw invalid('repair action plan differs');
  }
}
