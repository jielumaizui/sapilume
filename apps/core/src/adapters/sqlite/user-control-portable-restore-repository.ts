import type { PortableOwnerRestoreRecord, PortableOwnerRestoreWritePort } from '../../composition/portable-owner-records.js';
import type { SqliteDatabase } from './database.js';

export class SqliteUserControlPortableRestoreRepository implements PortableOwnerRestoreWritePort {
  readonly ownerId = 'user-control' as const;
  constructor(private readonly database: SqliteDatabase) {}

  writeRecord(record: PortableOwnerRestoreRecord): void {
    const body = record.body;
    if (record.recordType === 'USER') {
      this.database.run(
        `
        INSERT INTO uc_users (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?)
      `,
        body.userId as string,
        body.locale as string | null,
        body.onboardingStep as string,
        body.createdAtMs as number,
        body.updatedAtMs as number,
      );
      return;
    }
    if (record.recordType === 'MODEL_PROFILE_CANDIDATE') {
      this.database.run(
        `
        INSERT INTO uc_cognition_model_profiles (
          profile_id, model_role, adapter_kind, endpoint_url, model_id, destination_json,
          credential_ref, credential_fingerprint, limits_json, capability_fingerprint,
          state, generation, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, 'candidate', 1, ?, ?)
      `,
        body.profileId as string,
        body.modelRole as string,
        body.adapterKind as string,
        body.endpointUrl as string,
        body.modelId as string,
        body.destinationJsonUtf8 as string,
        body.limitsJsonUtf8 as string,
        body.createdAtMs as number,
        body.updatedAtMs as number,
      );
      return;
    }
    throw new Error('PORTABLE_USER_CONTROL_RECORD_UNSUPPORTED');
  }
}
