import { z } from 'zod';
import { DataUseScopeSchema } from '../data-lifecycle/data-lifecycle-contract.js';
import { AutonomyEnvelopeSchema } from '../user-control/autonomy-envelope.js';
import { ModelInputPermissionSchema } from '../data-lifecycle/model-input-permission.js';

export const CognitionReadinessSnapshotSchema = z
  .object({
    profileId: z.string().min(1),
    profileGeneration: z.number().int().positive(),
    destinationFingerprint: z.string().min(1),
    capabilityFingerprint: z.string().min(1),
    permissionId: z.string().min(1),
    permissionGeneration: z.number().int().positive(),
    permissionScope: DataUseScopeSchema,
    inputPermissions: z.array(ModelInputPermissionSchema).min(1).max(256),
    sourceScope: AutonomyEnvelopeSchema.shape.sourceScope.nullable(),
    agentRegistrationIds: z.array(z.string().min(1)).max(32),
  })
  .strict();
export type CognitionReadinessSnapshot = z.infer<typeof CognitionReadinessSnapshotSchema>;
export const CognitionReadinessScanSchema = z
  .object({
    generation: z.string().regex(/^[a-f0-9]{64}$/u),
    snapshot: CognitionReadinessSnapshotSchema,
    afterSubjectKey: z.string().nullable(),
    complete: z.boolean(),
  })
  .strict();
export type CognitionReadinessScan = z.infer<typeof CognitionReadinessScanSchema>;
export interface CognitionReadinessReference {
  readonly generation: string;
  readonly blockedOperationId: string;
  readonly profileId: string;
  readonly profileGeneration: number;
  readonly permissionId: string;
  readonly permissionGeneration: number;
}
export interface CognitionReadinessPersistence {
  requestReadinessRecovery(scan: CognitionReadinessScan | null): void;
  readReadinessRecovery(): CognitionReadinessScan | null;
  blockedReadinessSubjects(afterSubjectKey: string | null, limit: number): readonly { subjectKey: string; blockedOperationId: string }[];
  readinessAttempted(subjectKey: string, generation: string): boolean;
  readinessCoverageStart(operationId: string): number | null;
  advanceReadinessRecovery(generation: string, afterSubjectKey: string | null, complete: boolean): void;
}
