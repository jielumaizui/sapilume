import { z } from 'zod';
import { type DataEligibilityPort, type DataUseScope, DataUseScopeSchema, exactEligibleDataUseGrant } from './data-lifecycle-contract.js';

export const ModelInputPermissionSchema = z
  .object({
    permissionId: z.string().min(1),
    permissionGeneration: z.number().int().positive(),
    permissionScope: DataUseScopeSchema,
  })
  .strict();

export interface ModelInputPermission {
  readonly permissionId: string;
  readonly permissionGeneration: number;
  readonly permissionScope: DataUseScope;
}

/** Reference existing grants for every actual input Source; an absent cut requires explicit global permission. */
export function freezeModelInputPermissions(
  lifecycle: DataEligibilityPort,
  userId: string,
  scope: DataUseScope,
  sourceIds: readonly string[],
): readonly ModelInputPermission[] | null {
  const sources = [...new Set(sourceIds)].sort();
  if (sources.length > 256) return null;
  const permissions: ModelInputPermission[] = [];
  for (const sourceId of sources.length === 0 ? [null] : sources) {
    const permissionScope: DataUseScope = sourceId === null ? scope : { ...scope, source: { mode: 'EXACT', value: sourceId } };
    const grant = exactEligibleDataUseGrant(lifecycle.checkEligibility({ useKind: 'MODEL_PROCESSING', userId, scope: permissionScope }));
    if (grant === null) return null;
    permissions.push({ permissionId: grant.permissionId, permissionGeneration: grant.generation, permissionScope });
  }
  return permissions;
}

export function modelInputPermissionsCurrent(lifecycle: DataEligibilityPort, userId: string, permissions: readonly ModelInputPermission[]): boolean {
  return (
    permissions.length > 0 &&
    permissions.every((permission) => {
      const grant = exactEligibleDataUseGrant(lifecycle.checkEligibility({ useKind: 'MODEL_PROCESSING', userId, scope: permission.permissionScope }));
      return grant?.permissionId === permission.permissionId && grant.generation === permission.permissionGeneration;
    })
  );
}
