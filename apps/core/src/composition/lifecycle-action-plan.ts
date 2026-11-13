import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { LifecycleOperationArtifactEntry } from './lifecycle-operation-artifact.js';

export type LifecycleActionOwnerKind =
  | 'SERVICE'
  | 'IDENTITY'
  | 'CREDENTIAL'
  | 'EXTERNAL_EFFECT'
  | 'EXTERNAL_ASSET'
  | 'DATA'
  | 'EXECUTABLE'
  | 'MANAGED_OUTPUT'
  | 'INSTALL_CONTAINER'
  | 'INSTALL_LOG';
export type LifecycleActionKind = 'CREATE' | 'REPLACE' | 'DELETE' | 'REGISTER' | 'UNREGISTER';

export interface LifecycleActionState {
  readonly contentSchema: 'LIFECYCLE_ACTION_STATE_BYTES_V1' | 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1';
  readonly content: Uint8Array;
}

export interface LifecycleActionSpec {
  readonly ownerKind: LifecycleActionOwnerKind;
  readonly actionKind: LifecycleActionKind;
  readonly objectRef: string;
  readonly before?: LifecycleActionState | undefined;
  readonly after?: LifecycleActionState | undefined;
}

const invalid = (detail: string): Error => new Error(`LIFECYCLE_ACTION_PLAN_INVALID: ${detail}`);

function expectedStates(kind: LifecycleActionKind): readonly ['before' | 'after', ...('before' | 'after')[]] {
  if (kind === 'CREATE' || kind === 'REGISTER') return ['after'];
  if (kind === 'REPLACE') return ['before', 'after'];
  return ['before'];
}

/** Builds the only action-plan/state path mapping accepted by E operation artifacts. */
export function buildLifecycleActionPlan(
  path: string,
  actions: readonly LifecycleActionSpec[],
): { readonly plan: LifecycleOperationArtifactEntry; readonly states: readonly LifecycleOperationArtifactEntry[] } {
  if (actions.length > 256) throw invalid('action denominator exceeds 256');
  const states: LifecycleOperationArtifactEntry[] = [];
  const planActions = actions.map((action, ordinal) => {
    if (Buffer.byteLength(action.objectRef) < 1 || Buffer.byteLength(action.objectRef) > 8192) {
      throw invalid(`action ${ordinal} object ref is invalid`);
    }
    const expected = expectedStates(action.actionKind);
    for (const stateName of ['before', 'after'] as const) {
      const state = action[stateName];
      const required = expected.includes(stateName);
      if (required !== (state !== undefined)) throw invalid(`action ${ordinal} ${stateName} state presence is invalid`);
      if (state === undefined) continue;
      const credential = action.ownerKind === 'CREDENTIAL';
      if (credential !== (state.contentSchema === 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1')) {
        throw invalid(`action ${ordinal} state schema differs from its owner`);
      }
      states.push(
        Object.freeze({
          path: `action-states/${String(ordinal).padStart(3, '0')}/${stateName}.bin`,
          contentSchema: state.contentSchema,
          content: state.content,
        }),
      );
    }
    return Object.freeze({
      ordinal,
      ownerKind: action.ownerKind,
      actionKind: action.actionKind,
      objectRef: action.objectRef,
    });
  });
  const content = Buffer.from(canonicalJsonScj1({ schema: 'LIFECYCLE_ACTION_PLAN_V1', actions: planActions }, invalid), 'utf8');
  return Object.freeze({
    plan: Object.freeze({ path, contentSchema: 'LIFECYCLE_ACTION_PLAN_V1', content }),
    states: Object.freeze(states),
  });
}

export function credentialPresenceState(service: string, account: string, presence: 'ABSENT' | 'PRESENT'): LifecycleActionState {
  return Object.freeze({
    contentSchema: 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1',
    content: Buffer.from(
      canonicalJsonScj1(
        {
          schema: 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1',
          service,
          account,
          presence,
        },
        invalid,
      ),
      'utf8',
    ),
  });
}

export function lifecycleStateBytes(content: Uint8Array): LifecycleActionState {
  return Object.freeze({ contentSchema: 'LIFECYCLE_ACTION_STATE_BYTES_V1', content });
}
