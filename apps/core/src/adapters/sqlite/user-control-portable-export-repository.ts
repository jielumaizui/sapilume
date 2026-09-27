import { UserControlStateCorrupt } from '../../modules/user-control/user-control.js';
import { ModelAdapterKindSchema } from '../../modules/user-control/user-control-contract.js';
import type {
  PortableAgentRegistrationFact,
  PortableModelProfileCandidate,
  PortableUserControlUser,
  UserControlPortableExportReadPort,
} from '../../modules/user-control/portable-export-contract.js';
import type { SqliteDatabase } from './database.js';

function validNonnegative(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function boundedText(value: string, maximum: number): boolean {
  const bytes = Buffer.byteLength(value, 'utf8');
  return bytes >= 1 && bytes <= maximum;
}

/** Snapshot reader that excludes every UserControl credential and binding field by query shape. */
export class SqliteUserControlPortableExportRepository implements UserControlPortableExportReadPort {
  constructor(private readonly db: SqliteDatabase) {}

  user(): PortableUserControlUser {
    const rows = this.db.all<{
      user_id: string;
      locale: string | null;
      onboarding_step: string;
      created_at_ms: number;
      updated_at_ms: number;
    }>(`SELECT user_id, locale, onboarding_step, created_at_ms, updated_at_ms FROM uc_users`);
    const row = rows[0];
    if (
      rows.length !== 1 ||
      row === undefined ||
      !boundedText(row.user_id, 512) ||
      (row.locale !== null && row.locale !== 'zh' && row.locale !== 'en') ||
      !boundedText(row.onboarding_step, 128) ||
      !validNonnegative(row.created_at_ms) ||
      !validNonnegative(row.updated_at_ms)
    )
      throw new UserControlStateCorrupt();
    return {
      userId: row.user_id,
      locale: row.locale,
      onboardingStep: row.onboarding_step,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
    };
  }

  *modelProfileCandidates(): Iterable<PortableModelProfileCandidate> {
    for (const row of this.db.iterate<{
      profile_id: string;
      model_role: string;
      adapter_kind: string;
      endpoint_url: string;
      model_id: string;
      destination_json: string;
      limits_json: string;
      created_at_ms: number;
      updated_at_ms: number;
    }>(`
      SELECT profile_id, model_role, adapter_kind, endpoint_url, model_id,
             destination_json, limits_json, created_at_ms, updated_at_ms
      FROM uc_cognition_model_profiles
      ORDER BY json_array(profile_id) COLLATE BINARY
    `)) {
      const adapterKind = ModelAdapterKindSchema.safeParse(row.adapter_kind);
      if (
        !boundedText(row.profile_id, 512) ||
        (row.model_role !== 'LLM' && row.model_role !== 'EMBEDDING' && row.model_role !== 'RERANKER') ||
        !adapterKind.success ||
        (row.model_role !== 'LLM' && row.adapter_kind !== 'OPENAI_COMPATIBLE') ||
        !boundedText(row.endpoint_url, 4096) ||
        !boundedText(row.model_id, 4096) ||
        !boundedText(row.destination_json, 16 * 1024 * 1024) ||
        !boundedText(row.limits_json, 16 * 1024 * 1024) ||
        !validNonnegative(row.created_at_ms) ||
        !validNonnegative(row.updated_at_ms)
      )
        throw new UserControlStateCorrupt();
      yield {
        profileId: row.profile_id,
        modelRole: row.model_role,
        adapterKind: adapterKind.data,
        endpointUrl: row.endpoint_url,
        modelId: row.model_id,
        destinationJsonUtf8: row.destination_json,
        limitsJsonUtf8: row.limits_json,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms,
      };
    }
  }

  *agentRegistrationFacts(): Iterable<PortableAgentRegistrationFact> {
    for (const row of this.db.iterate<{ agent_registration_id: string; agent_type: string }>(`
      SELECT agent_registration_id, agent_type
      FROM uc_agent_registrations
      ORDER BY agent_registration_id COLLATE BINARY
    `)) {
      if (!boundedText(row.agent_registration_id, 512) || !boundedText(row.agent_type, 128)) {
        throw new UserControlStateCorrupt();
      }
      yield { agentRegistrationId: row.agent_registration_id, agentType: row.agent_type };
    }
  }
}
