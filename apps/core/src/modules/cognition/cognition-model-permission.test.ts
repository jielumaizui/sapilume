import { describe, expect, it } from 'vitest';
import type { DataUseGrant } from '../data-lifecycle/data-lifecycle-contract.js';
import { cognitionModelPermissionScope, cognitionModelPurposeFor, freezeCognitionModelPermission } from './cognition-model-permission.js';

const destinationFingerprint = `sha256:${'d'.repeat(64)}`;
const model = {
  adapter: {} as never,
  profileId: 'profile-1',
  profileGeneration: 3,
  destinationFingerprint,
  capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
  timeoutMs: 30_000,
};

function grant(): DataUseGrant {
  return {
    permissionId: 'grant-1',
    useKind: 'MODEL_PROCESSING',
    userId: 'user-1',
    scope: cognitionModelPermissionScope(model),
    state: 'granted',
    generation: 7,
    retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

describe('Cognition model permission InputCut', () => {
  it('defaults only legacy operation kinds to their established purposes', () => {
    expect(cognitionModelPurposeFor('INTERPRETATION')).toBe('COGNITION_INTERPRETATION');
    expect(cognitionModelPurposeFor('CONSOLIDATION')).toBe('COGNITION_CONSOLIDATION');
  });

  it('asks DataLifecycle for the exact role, purpose, profile and destination', () => {
    expect(cognitionModelPermissionScope(model)).toMatchObject({
      processingLocation: { mode: 'EXACT', value: 'REMOTE' },
      provider: { mode: 'EXACT', value: 'profile-1' },
      profileGeneration: { mode: 'EXACT', value: 3 },
      modelRole: { mode: 'EXACT', value: 'LLM' },
      modelPurpose: { mode: 'EXACT', value: 'COGNITION_INTERPRETATION' },
      destinationFingerprint: { mode: 'EXACT', value: destinationFingerprint },
    });
  });

  it('freezes one grant identity and complete scope, rejecting ambiguity', () => {
    const exactGrant = grant();
    expect(
      freezeCognitionModelPermission(model, {
        eligible: true,
        generation: 7,
        matchedGrants: [exactGrant],
      }),
    ).toEqual({
      contractVersion: 2,
      permissionId: 'grant-1',
      permissionGeneration: 7,
      permissionScope: exactGrant.scope,
      modelRole: 'LLM',
      modelPurpose: 'COGNITION_INTERPRETATION',
      providerId: 'profile-1',
      profileGeneration: 3,
      processingLocation: 'REMOTE',
      destinationFingerprint,
      capabilityFingerprint: `sha256:${'c'.repeat(64)}`,
    });
    expect(
      freezeCognitionModelPermission(model, {
        eligible: false,
        generation: 7,
        matchedGrants: [],
      }),
    ).toBeNull();
    expect(
      freezeCognitionModelPermission(model, {
        eligible: true,
        generation: 8,
        matchedGrants: [exactGrant, { ...exactGrant, permissionId: 'grant-2' }],
      }),
    ).toBeNull();
  });

  it('freezes judgment-standard extraction as its own exact remote purpose', () => {
    const scope = cognitionModelPermissionScope(model, 'JUDGMENT_STANDARD_EXTRACTION');
    const exactGrant = { ...grant(), scope };

    expect(scope.modelPurpose).toEqual({ mode: 'EXACT', value: 'JUDGMENT_STANDARD_EXTRACTION' });
    expect(
      freezeCognitionModelPermission(
        model,
        {
          eligible: true,
          generation: exactGrant.generation,
          matchedGrants: [exactGrant],
        },
        'JUDGMENT_STANDARD_EXTRACTION',
      ),
    ).toMatchObject({
      permissionId: exactGrant.permissionId,
      permissionGeneration: exactGrant.generation,
      permissionScope: scope,
      modelPurpose: 'JUDGMENT_STANDARD_EXTRACTION',
    });
  });
});
