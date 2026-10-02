import { dataUseGrantCovers, exactDataUseScope, parseDataUseScopeJson } from '../../data-lifecycle/data-lifecycle-contract.js';
import type { SqliteDatabase } from '../../../adapters/sqlite/database.js';
import { modelDestinationFingerprint } from '../../../support/model-destination-fingerprint.js';
import type { ModelDestinationPolicy } from '../../user-control/user-control-contract.js';
import type { ContextWorkerSelectionRequest } from './context-worker-protocol.js';
interface ModelGrantRow {
  readonly permission_id: string;
  readonly scope_json: string;
  readonly generation: number;
}

export function validateVectorQuery(
  db: SqliteDatabase,
  request: ContextWorkerSelectionRequest & { readonly evaluationPair?: true },
  owner: { readonly watermark: number },
): Float32Array | null {
  const proof = request.vectorQuery;
  if (proof === null) return null;
  const queryPurpose = proof.queryPurpose ?? 'EMBEDDING_QUERY';
  if (queryPurpose !== (request.evaluationPair ? 'EVOLUTION_EVALUATION' : 'EMBEDDING_QUERY')) return null;
  const bytes = Buffer.from(proof.vectorBase64, 'base64');
  if (bytes.byteLength !== proof.dimension * Float32Array.BYTES_PER_ELEMENT) return null;
  const copied = Uint8Array.from(bytes);
  const vector = new Float32Array(copied.buffer);
  let magnitude = 0;
  for (const value of vector) magnitude += value * value;
  if (!Number.isFinite(magnitude) || magnitude <= 0) return null;
  const generation = db.get<{
    profile_id: string;
    profile_generation: number;
    destination_fingerprint: string;
    capability_fingerprint: string;
    model_id: string;
    dimension: number;
    permission_id: string;
    permission_generation: number;
    deletion_generation: number;
    cognition_watermark: number;
    current_head_digest: string;
    expected_item_count: number;
    status: string;
  }>(
    `SELECT profile_id, profile_generation, destination_fingerprint,
            capability_fingerprint, model_id, dimension, permission_id,
            permission_generation, deletion_generation, cognition_watermark,
            current_head_digest, expected_item_count, status
     FROM app_cognition_vector_generations WHERE generation_id = ?`,
    proof.generationId,
  );
  const deletionGeneration = db.get<{ deletion_generation: number }>(
    `SELECT deletion_generation FROM dl_owner_generation_watermarks WHERE metadata_id = 1`,
  )?.deletion_generation;
  const activeHeadCount = db.get<{ count: number }>(
    `SELECT count(*) AS count FROM cg_cognitions AS cognition
     JOIN cg_revisions AS revision ON revision.cognitive_revision_id = cognition.current_revision_id
     WHERE cognition.lifecycle_state = 'ACTIVE' AND revision.lifecycle_state = 'ACTIVE'`,
  )?.count;
  if (
    generation === undefined ||
    generation.status !== 'ACTIVE' ||
    generation.profile_id !== proof.profileId ||
    generation.profile_generation !== proof.profileGeneration ||
    generation.destination_fingerprint !== proof.destinationFingerprint ||
    generation.capability_fingerprint !== proof.capabilityFingerprint ||
    generation.model_id !== proof.modelId ||
    generation.dimension !== proof.dimension ||
    generation.permission_id !== proof.indexPermissionId ||
    generation.permission_generation !== proof.indexPermissionGeneration ||
    generation.deletion_generation !== proof.deletionGeneration ||
    generation.cognition_watermark !== proof.cognitionWatermark ||
    generation.current_head_digest !== proof.currentHeadDigest ||
    owner.watermark !== proof.cognitionWatermark ||
    deletionGeneration !== proof.deletionGeneration ||
    activeHeadCount !== generation.expected_item_count
  )
    return null;
  const profile = db.get<{
    model_role: string;
    model_id: string;
    destination_json: string;
    limits_json: string;
    capability_fingerprint: string | null;
    state: string;
    generation: number;
  }>(
    `SELECT model_role, model_id, destination_json, limits_json,
            capability_fingerprint, state, generation
     FROM uc_cognition_model_profiles WHERE profile_id = ?`,
    proof.profileId,
  );
  if (
    profile === undefined ||
    profile.model_role !== 'EMBEDDING' ||
    profile.state !== 'active' ||
    profile.generation !== proof.profileGeneration ||
    profile.model_id !== proof.modelId ||
    profile.capability_fingerprint !== proof.capabilityFingerprint ||
    JSON.parse(profile.limits_json).dimension !== proof.dimension ||
    modelDestinationFingerprint(JSON.parse(profile.destination_json) as ModelDestinationPolicy) !== proof.destinationFingerprint
  )
    return null;
  const expectedBase = {
    processingLocation: 'REMOTE',
    provider: proof.profileId,
    profileGeneration: proof.profileGeneration,
    modelRole: 'EMBEDDING',
    destinationFingerprint: proof.destinationFingerprint,
  } as const;
  const grants = db.all<ModelGrantRow>(
    `SELECT permission_id, scope_json, generation FROM dl_data_use_grants
     WHERE use_kind = 'MODEL_PROCESSING' AND user_id = ? AND state = 'granted'`,
    request.userId,
  );
  return exactGrantCovers(
    grants,
    proof.indexPermissionId,
    proof.indexPermissionGeneration,
    exactDataUseScope({
      ...expectedBase,
      modelPurpose: 'EMBEDDING_INDEX',
    }),
  ) &&
    (proof.inputPermissions === undefined
      ? exactGrantCovers(
          grants,
          proof.queryPermissionId,
          proof.queryPermissionGeneration,
          exactDataUseScope({
            ...expectedBase,
            modelPurpose: queryPurpose,
          }),
        )
      : proof.inputPermissions.every(
          (ref) =>
            dataUseGrantCovers(
              'MODEL_PROCESSING',
              ref.permissionScope,
              exactDataUseScope({
                ...expectedBase,
                modelPurpose: queryPurpose,
                ...(ref.permissionScope.source.mode === 'EXACT' ? { source: ref.permissionScope.source.value } : {}),
              }),
            ) && exactGrantCovers(grants, ref.permissionId, ref.permissionGeneration, ref.permissionScope),
        ))
    ? vector
    : null;
}

function exactGrantCovers(grants: readonly ModelGrantRow[], permissionId: string, generation: number, scope: ReturnType<typeof exactDataUseScope>): boolean {
  const matching = grants.filter((grant) => dataUseGrantCovers('MODEL_PROCESSING', parseDataUseScopeJson(grant.scope_json), scope));
  return matching.length === 1 && matching[0]!.permission_id === permissionId && matching[0]!.generation === generation;
}
