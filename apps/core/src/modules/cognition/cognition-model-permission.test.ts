import { describe, expect, it } from 'vitest';
import { type DataEligibilityPort, type DataUseGrant, dataUseGrantCovers } from '../data-lifecycle/data-lifecycle-contract.js';
import { modelInputPermissionsCurrent } from '../data-lifecycle/model-input-permission.js';
import { cognitionModelPermissionScope, cognitionModelPurposeFor, freezeCognitionModelPermission } from './cognition-model-permission.js';

const destinationFingerprint = 'sha256:' + 'd'.repeat(64);
const model = {
  adapter: {} as never,
  profileId: 'profile-1',
  profileGeneration: 3,
  destinationFingerprint,
  capabilityFingerprint: 'sha256:' + 'c'.repeat(64),
  timeoutMs: 30_000,
};

function grant(sourceId?: string): DataUseGrant {
  const scope = cognitionModelPermissionScope(model);
  return {
    permissionId: sourceId ?? 'global-grant',
    useKind: 'MODEL_PROCESSING',
    userId: 'user-1',
    scope: sourceId === undefined ? scope : { ...scope, source: { mode: 'EXACT', value: sourceId } },
    state: 'granted',
    generation: 7,
    retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}
function lifecycle(grants: readonly DataUseGrant[]): DataEligibilityPort {
  return {
    checkEligibility: (request) => {
      const matchedGrants = grants.filter(
        (item) => item.state === 'granted' && item.userId === request.userId && dataUseGrantCovers(request.useKind, item.scope, request.scope),
      );
      return { eligible: matchedGrants.length > 0, generation: 99, matchedGrants };
    },
  };
}

describe('Cognition model permission InputCut', () => {
  it('keeps established purposes and asks for the exact role, profile and destination', () => {
    expect(cognitionModelPurposeFor('INTERPRETATION')).toBe('COGNITION_INTERPRETATION');
    expect(cognitionModelPurposeFor('CONSOLIDATION')).toBe('COGNITION_CONSOLIDATION');
    expect(cognitionModelPermissionScope(model)).toMatchObject({
      processingLocation: { mode: 'EXACT', value: 'REMOTE' },
      provider: { mode: 'EXACT', value: 'profile-1' },
      profileGeneration: { mode: 'EXACT', value: 3 },
      modelRole: { mode: 'EXACT', value: 'LLM' },
      modelPurpose: { mode: 'EXACT', value: 'COGNITION_INTERPRETATION' },
      destinationFingerprint: { mode: 'EXACT', value: destinationFingerprint },
    });
  });

  it('freezes each actual Source with its own grant generation, deduplicating the input cut', () => {
    const snapshot = freezeCognitionModelPermission(model, lifecycle([grant('a'), grant('b')]), 'user-1', ['b', 'a', 'a']);
    expect(snapshot).toMatchObject({ contractVersion: 3, permissionId: 'a', permissionGeneration: 7, modelPurpose: 'COGNITION_INTERPRETATION' });
    expect(snapshot && 'inputPermissions' in snapshot ? snapshot.inputPermissions : null).toEqual(
      ['a', 'b'].map((id) => ({
        permissionId: id,
        permissionGeneration: 7,
        permissionScope: grant(id).scope,
      })),
    );
    expect(freezeCognitionModelPermission(model, lifecycle([grant('a')]), 'user-1', ['a', 'b'])).toBeNull();
    expect(freezeCognitionModelPermission(model, lifecycle([grant('a')]), 'user-1', ['outside'])).toBeNull();
  });

  it('rejects overlapping grants and cannot use a Source grant for an unspecified cut', () => {
    expect(freezeCognitionModelPermission(model, lifecycle([grant('a'), grant()]), 'user-1', ['a'])).toBeNull();
    expect(freezeCognitionModelPermission(model, lifecycle([grant('a')]), 'user-1', [])).toBeNull();
    expect(freezeCognitionModelPermission(model, lifecycle([grant()]), 'user-1', [])).toMatchObject({ permissionId: 'global-grant' });
  });

  it('checks every frozen Source on revocation or generation changes, including cuts covered by one global grant', () => {
    const snapshot = freezeCognitionModelPermission(model, lifecycle([grant()]), 'user-1', ['a', 'b']);
    if (snapshot === null || !('inputPermissions' in snapshot) || snapshot.inputPermissions === undefined) throw new Error('missing snapshot');
    expect(snapshot.inputPermissions.map((permission) => permission.permissionScope.source)).toEqual([
      { mode: 'EXACT', value: 'a' },
      { mode: 'EXACT', value: 'b' },
    ]);
    expect(modelInputPermissionsCurrent(lifecycle([grant()]), 'user-1', snapshot.inputPermissions)).toBe(true);
    expect(modelInputPermissionsCurrent(lifecycle([{ ...grant(), generation: 8 }]), 'user-1', snapshot.inputPermissions)).toBe(false);
    expect(modelInputPermissionsCurrent(lifecycle([]), 'user-1', snapshot.inputPermissions)).toBe(false);
  });

  it('does not borrow another purpose, profile or destination grant', () => {
    const exactGrant = grant('a');
    for (const field of ['modelPurpose', 'provider', 'destinationFingerprint'] as const) {
      expect(
        freezeCognitionModelPermission(
          model,
          lifecycle([{ ...exactGrant, scope: { ...exactGrant.scope, [field]: { mode: 'EXACT', value: 'other' } } }]),
          'user-1',
          ['a'],
        ),
      ).toBeNull();
    }
    const scope = { ...cognitionModelPermissionScope(model, 'JUDGMENT_STANDARD_EXTRACTION'), source: { mode: 'EXACT' as const, value: 'a' } };
    expect(freezeCognitionModelPermission(model, lifecycle([{ ...exactGrant, scope }]), 'user-1', ['a'], 'JUDGMENT_STANDARD_EXTRACTION')).toMatchObject({
      permissionScope: scope,
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
    });
  });
});
