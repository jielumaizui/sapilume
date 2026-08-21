import { randomUUID } from 'node:crypto';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import { modelProfileCredentialService } from '@sapilume/contracts/credential-account';
import type { SqliteDatabase } from './database.js';

interface ModelCredentialRow {
  readonly profile_id: string;
  readonly model_role: 'LLM' | 'EMBEDDING' | 'RERANKER';
  readonly credential_ref: string | null;
  readonly generation: number;
}

interface BindingCredentialRow {
  readonly binding_id: string;
  readonly keychain_account: string;
}

export interface RetainedUninstallCredentialRef {
  readonly service: string;
  readonly account: string;
  readonly ownerKind: 'MODEL_PROFILE' | 'AGENT_BINDING';
  readonly ownerId: string;
}

/** The one SQLite transaction that fences every remote model and local Agent binding. */
export class RetainedUninstallRepository {
  constructor(private readonly database: SqliteDatabase) {}

  prepare(operationId: string, nowMs: number): readonly RetainedUninstallCredentialRef[] {
    return this.database.transaction(() => {
      const marker = this.database.get<{ value: string }>(`SELECT value FROM app_settings WHERE key = 'installation.retained_uninstall_operation_id'`)?.value;
      if (marker === operationId) {
        this.assertPrepared();
        return this.listCredentialCleanupRefs();
      }
      if (marker !== undefined) {
        this.assertCredentialCleanupTerminal();
        this.database.run(
          `DELETE FROM uc_credential_cleanup_operations
           WHERE owner_kind IN ('MODEL_PROFILE', 'AGENT_BINDING') AND status = 'COMPLETED'`,
        );
      }
      const models = this.database.all<ModelCredentialRow>(
        `SELECT profile_id, model_role, credential_ref, generation
         FROM uc_cognition_model_profiles
         ORDER BY model_role, profile_id`,
      );
      const bindings = this.database.all<BindingCredentialRow>(
        `SELECT binding_id, keychain_account
         FROM uc_local_agent_bindings
         WHERE status = 'active'
         ORDER BY binding_id`,
      );
      const refs: RetainedUninstallCredentialRef[] = [
        ...models
          .filter((row): row is ModelCredentialRow & { credential_ref: string } => row.credential_ref !== null)
          .map((row) => ({
            service: modelProfileCredentialService(row.model_role),
            account: row.credential_ref,
            ownerKind: 'MODEL_PROFILE' as const,
            ownerId: row.profile_id,
          })),
        ...bindings.map((row) => ({
          service: AGENT_BINDING_CREDENTIAL_SERVICE,
          account: row.keychain_account,
          ownerKind: 'AGENT_BINDING' as const,
          ownerId: row.binding_id,
        })),
      ].sort(
        (left, right) =>
          Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)) || Buffer.compare(Buffer.from(left.account), Buffer.from(right.account)),
      );
      for (const row of models) {
        const updated = this.database.run(
          `UPDATE uc_cognition_model_profiles
           SET credential_ref = NULL, credential_fingerprint = NULL,
               capability_fingerprint = NULL, state = 'candidate', generation = generation + 1,
               updated_at_ms = ?
           WHERE profile_id = ? AND credential_ref IS ? AND generation = ?`,
          nowMs,
          row.profile_id,
          row.credential_ref,
          row.generation,
        );
        if (updated.changes !== 1) throw new Error('RETAINED_UNINSTALL_MODEL_CAS_FAILED');
      }
      for (const row of bindings) {
        const updated = this.database.run(
          `UPDATE uc_local_agent_bindings
           SET status = 'revoked', revoked_at_ms = ?
           WHERE binding_id = ? AND status = 'active'`,
          nowMs,
          row.binding_id,
        );
        if (updated.changes !== 1) throw new Error('RETAINED_UNINSTALL_BINDING_CAS_FAILED');
      }
      for (const value of refs) {
        this.database.run(
          `INSERT INTO uc_credential_cleanup_operations (
             cleanup_id, service, account, owner_kind, owner_id, status, due_at_ms, created_at_ms
           ) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
          randomUUID(),
          value.service,
          value.account,
          value.ownerKind,
          value.ownerId,
          nowMs,
          nowMs,
        );
      }
      this.database.run(
        `INSERT INTO app_settings (key, value, updated_at_ms)
         VALUES ('installation.retained_uninstall_operation_id', ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
        operationId,
        nowMs,
      );
      return Object.freeze(refs.map((value) => Object.freeze(value)));
    });
  }

  listCredentialCleanupRefs(): readonly RetainedUninstallCredentialRef[] {
    return Object.freeze(
      this.database
        .all<{
          service: string;
          account: string;
          owner_kind: 'MODEL_PROFILE' | 'AGENT_BINDING';
          owner_id: string;
        }>(
          `SELECT service, account, owner_kind, owner_id
       FROM uc_credential_cleanup_operations
       WHERE owner_kind IN ('MODEL_PROFILE', 'AGENT_BINDING')
       ORDER BY service, account`,
        )
        .map((row) =>
          Object.freeze({
            service: row.service,
            account: row.account,
            ownerKind: row.owner_kind,
            ownerId: row.owner_id,
          }),
        ),
    );
  }

  assertPrepared(): void {
    const models =
      this.database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM uc_cognition_model_profiles
       WHERE credential_ref IS NOT NULL OR credential_fingerprint IS NOT NULL
          OR capability_fingerprint IS NOT NULL OR state != 'candidate'`,
      )?.count ?? 0;
    const bindings = this.database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM uc_local_agent_bindings WHERE status = 'active'`)?.count ?? 0;
    if (models !== 0 || bindings !== 0) throw new Error('RETAINED_UNINSTALL_DB_ATTESTATION_FAILED');
  }

  completeCredentialCleanup(service: string, account: string, nowMs: number): void {
    const existing = this.database.get<{ status: string }>(
      `SELECT status FROM uc_credential_cleanup_operations WHERE service = ? AND account = ?`,
      service,
      account,
    );
    if (existing === undefined) return;
    if (existing.status === 'COMPLETED') return;
    const updated = this.database.run(
      `UPDATE uc_credential_cleanup_operations
       SET status = 'COMPLETED', completed_at_ms = ?, claim_token = NULL, lease_until_ms = NULL
       WHERE service = ? AND account = ? AND status IN ('PENDING', 'CLAIMED')`,
      nowMs,
      service,
      account,
    );
    if (updated.changes !== 1) throw new Error('RETAINED_UNINSTALL_CREDENTIAL_CLEANUP_STATE_INVALID');
  }

  assertCredentialCleanupTerminal(): void {
    const pending =
      this.database.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM uc_credential_cleanup_operations
       WHERE owner_kind IN ('MODEL_PROFILE', 'AGENT_BINDING') AND status IN ('PENDING', 'CLAIMED')`,
      )?.count ?? 0;
    if (pending !== 0) throw new Error('RETAINED_UNINSTALL_CREDENTIAL_CLEANUP_PENDING');
  }
}
