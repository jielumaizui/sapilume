import type { SqliteDatabase } from '../../../adapters/sqlite/database.js';
import { sourceExactRefAvailable } from '../../../adapters/sqlite/source-capability-lineage.js';
import { dataUseGrantCovers, exactDataUseScope, parseDataUseScopeJson } from '../../data-lifecycle/data-lifecycle-contract.js';

export function hasCapabilityExecution(
  db: SqliteDatabase,
  request: {
    readonly userId: string;
    readonly executionId: string;
    readonly inputCutDigest: string;
    readonly permissionId: string;
    readonly permissionGeneration: number;
    readonly allowWaiting?: boolean;
    readonly allowCompleted?: boolean;
    readonly acceptedStep?: boolean;
  },
): boolean {
  const row = db.get<{
    user_id: string;
    input_cut_digest: string;
    input_cut_json: string;
    permission_id: string;
    permission_generation: number;
    state: string;
    restore_epoch: number;
  }>(
    `SELECT user_id, input_cut_digest, input_cut_json, permission_id, permission_generation, state, restore_epoch
      FROM ac_executions WHERE execution_id = ?`,
    request.executionId,
  );
  const restoreEpoch = db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
  if (
    row === undefined ||
    row.user_id !== request.userId ||
    row.input_cut_digest !== request.inputCutDigest ||
    row.permission_id !== request.permissionId ||
    row.permission_generation !== request.permissionGeneration ||
    ![
      'ACCEPTED',
      'RUNNING',
      ...(request.allowWaiting === true ? ['WAITING_OBSERVATION'] : []),
      ...(request.allowCompleted === true ? ['SUCCEEDED'] : []),
    ].includes(row.state) ||
    row.restore_epoch !== restoreEpoch
  )
    return false;
  const grant = db.get<{ user_id: string; use_kind: string; state: string; generation: number; scope_json: string }>(
    'SELECT user_id, use_kind, state, generation, scope_json FROM dl_data_use_grants WHERE permission_id = ?',
    request.permissionId,
  );
  const scope = exactDataUseScope({ operation: request.executionId, source: request.inputCutDigest });
  if (
    grant === undefined ||
    grant.user_id !== request.userId ||
    grant.use_kind !== 'CAPABILITY_EXECUTION' ||
    (request.acceptedStep !== true && (grant.state !== 'granted' || grant.generation !== request.permissionGeneration)) ||
    !dataUseGrantCovers('CAPABILITY_EXECUTION', parseDataUseScopeJson(grant.scope_json), scope)
  )
    return false;
  let cut: { refs?: readonly { sourceId: string; sourceRevisionId: string; evidenceSpanId: string; sourceGeneration: number }[] };
  try {
    cut = JSON.parse(row.input_cut_json) as typeof cut;
  } catch {
    return false;
  }
  if (!Array.isArray(cut.refs) || cut.refs.length < 1 || cut.refs.length > 21) return false;
  const continuation = db.get<{ source_refs_json: string; permission_id: string; permission_generation: number; cut_digest: string }>(
    'SELECT source_refs_json, permission_id, permission_generation, cut_digest FROM ac_continuation_cuts WHERE execution_id = ? ORDER BY sequence DESC LIMIT 1',
    request.executionId,
  );
  let currentRefs = cut.refs;
  if (continuation !== undefined) {
    const continuedGrant = db.get<{ user_id: string; use_kind: string; state: string; generation: number; scope_json: string }>(
      'SELECT user_id, use_kind, state, generation, scope_json FROM dl_data_use_grants WHERE permission_id = ?',
      continuation.permission_id,
    );
    if (
      continuedGrant?.user_id !== request.userId ||
      continuedGrant.use_kind !== 'CAPABILITY_EXECUTION' ||
      (request.acceptedStep !== true && (continuedGrant.state !== 'granted' || continuedGrant.generation !== continuation.permission_generation)) ||
      !dataUseGrantCovers(
        'CAPABILITY_EXECUTION',
        parseDataUseScopeJson(continuedGrant.scope_json),
        exactDataUseScope({ operation: request.executionId, source: continuation.cut_digest }),
      )
    )
      return false;
    const additional: unknown = JSON.parse(continuation.source_refs_json);
    if (!Array.isArray(additional) || additional.length !== 1) return false;
    currentRefs = [...currentRefs, ...additional];
  }
  return currentRefs.every(
    (ref) =>
      Number.isSafeInteger(ref.sourceGeneration) &&
      ref.sourceGeneration >= 1 &&
      db.get<{ source_generation: number }>('SELECT source_generation FROM se_sources WHERE source_id = ?', ref.sourceId)?.source_generation ===
        ref.sourceGeneration &&
      sourceExactRefAvailable(db, ref, request.userId),
  );
}
