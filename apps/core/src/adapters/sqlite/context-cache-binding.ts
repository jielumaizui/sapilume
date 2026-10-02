import type { SqliteDatabase } from './database.js';
import { digest } from '../../modules/context/context-request-identity.js';
import { CONTEXT_RENDERER_VERSION } from '../../modules/context/context-contract.js';
import { CONTEXT_POLICY_SELECTION_VERSION } from '../../modules/context/context-policy-selection.js';
import { RETRIEVAL_POLICY_VERSION } from '../../modules/context/retrieval-shortcut.js';
import { RETRIEVAL_TERMS_VERSION } from '../../modules/context/retrieval-terms.js';
import { TASK_QUERY_VERSION } from '../../modules/context/task-query.js';
import { TASK_QUERY_PROMPT_VERSION } from '../../modules/context/task-query-model.js';
import {
  DECISION_SITUATION_INTERPRETER_VERSION,
  DECISION_SUPPORT_SELECTOR_VERSION,
  DECISION_SUPPORT_RENDERER_VERSION,
} from '../../modules/context/decision-support-versions.js';
import {
  EVIDENCE_ANSWER_PACKAGING_VERSION,
  EVIDENCE_ANSWER_SERIALIZER_VERSION,
  EVIDENCE_ANSWER_VALIDATOR_VERSION,
  EVIDENCE_ANSWER_RENDERER_VERSION,
} from '../../modules/context/evidence-answer-contract.js';

/** Read the current original owners; this digest has no state of its own. */
export function contextCacheBinding(db: SqliteDatabase): string {
  return digest({
    versions: [
      CONTEXT_RENDERER_VERSION,
      CONTEXT_POLICY_SELECTION_VERSION,
      RETRIEVAL_POLICY_VERSION,
      RETRIEVAL_TERMS_VERSION,
      TASK_QUERY_VERSION,
      TASK_QUERY_PROMPT_VERSION,
      DECISION_SITUATION_INTERPRETER_VERSION,
      DECISION_SUPPORT_SELECTOR_VERSION,
      DECISION_SUPPORT_RENDERER_VERSION,
      EVIDENCE_ANSWER_PACKAGING_VERSION,
      EVIDENCE_ANSWER_SERIALIZER_VERSION,
      EVIDENCE_ANSWER_VALIDATOR_VERSION,
      EVIDENCE_ANSWER_RENDERER_VERSION,
    ],
    restore: db.get('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1'),
    deletion: db.get('SELECT deletion_generation FROM dl_owner_generation_watermarks WHERE metadata_id = 1'),
    permissions: db.all(
      `SELECT use_kind, current_generation FROM dl_data_use_generations
       WHERE use_kind IN ('CONTEXT_DELIVERY', 'MODEL_PROCESSING') ORDER BY use_kind`,
    ),
    models: db.all(
      `SELECT model_role, profile_id, generation, model_id, capability_fingerprint, destination_json, limits_json
       FROM uc_cognition_model_profiles WHERE state = 'active' ORDER BY model_role, profile_id`,
    ),
  });
}
