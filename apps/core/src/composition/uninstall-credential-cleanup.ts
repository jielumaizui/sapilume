import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import {
  agentBindingCredentialAccount,
  bootstrapCredentialAccount,
  modelProfileCredentialService,
} from '@sapilume/contracts/credential-account';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { config } from '../config.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
import { SUPPORTED_AGENT_CATALOG } from '../modules/user-control/agent-catalog.js';
import type { AgentTypeId } from '../modules/user-control/user-control-contract.js';
import { ControlCenterRuntimeFiles } from './control-center-runtime.js';
import {
  CONTROL_CENTER_BOOTSTRAP_SERVICE,
  CONNECTOR_BOOTSTRAP_SERVICE,
} from './control-center-credential.js';
import type { InstallLayout } from './install-layout.js';

interface CredentialCleanupFailure {
  step: string;
  message: string;
  recoveryAction: string;
}

/** Deletes only credentials proven to belong to the uninstall target. */
export async function deleteOwnedRuntimeCredentials(
  layout: InstallLayout,
  credentials: SecureCredentialStore,
  credentialStoreLabel: string,
  installedAgentTypes: readonly AgentTypeId[],
  failures: CredentialCleanupFailure[],
): Promise<void> {
  const runtimeFiles = new ControlCenterRuntimeFiles(layout.dataDir);
  let retainedInstallationId: string | null = null;
  let registeredAccounts: Array<{ service: string; account: string }> = [];
  try {
    retainedInstallationId = runtimeFiles.readInstallationIdentity();
    registeredAccounts = runtimeFiles.listCredentialAccounts();
  } catch (error) {
    failures.push({
      step: 'installation-identity',
      message: error instanceof Error ? error.message : String(error),
      recoveryAction: `repair ${join(layout.dataDir, 'installation.identity.json')} before retrying uninstall`,
    });
  }

  let databaseInstallationId: string | null = null;
  let databaseBindings: Array<{ agentType: string; account: string }> = [];
  let databaseModelAccounts: Array<{ service: string; account: string }> = [];
  let databaseUnreadable = false;
  const dbPath = join(layout.dataDir, 'sapilume.db');
  if (existsSync(dbPath)) {
    try {
      const db = openDatabase(dbPath, config.sqliteBusyTimeoutMs.value);
      try {
        databaseInstallationId = new SqliteInstallationRepository(db).get()?.installationId ?? null;
        databaseBindings = db.all<{ agent_type: string; keychain_account: string }>(
          `SELECT DISTINCT registration.agent_type, binding.keychain_account
           FROM uc_local_agent_bindings AS binding
           JOIN uc_agent_registrations AS registration
             ON registration.agent_registration_id = binding.agent_registration_id`,
        ).map((row) => ({ agentType: row.agent_type, account: row.keychain_account }));
        const acceptModelAccount = (
          service: string,
          account: string,
          ownerId: string,
          roleHint?: string,
        ): void => {
          const role = roleHint === 'LLM' || roleHint === 'EMBEDDING'
            ? roleHint
            : service === modelProfileCredentialService('LLM')
              ? 'LLM'
              : service === modelProfileCredentialService('EMBEDDING')
                ? 'EMBEDDING'
                : null;
          const prefix = role === null ? '' : `${role.toLowerCase()}-${ownerId}-`;
          const versionId = account.slice(prefix.length);
          if (
            role === null ||
            service !== modelProfileCredentialService(role) ||
            !account.startsWith(prefix) ||
            !/^[a-zA-Z0-9-]+$/.test(versionId)
          ) {
            failures.push({
              step: 'installation-identity',
              message: `database contains an unrecognized model credential account ${account}`,
              recoveryAction: 'repair the model profile credential ownership before retrying uninstall',
            });
            return;
          }
          databaseModelAccounts.push({ service, account });
        };
        for (const row of db.all<{
          profile_id: string;
          model_role: string;
          credential_ref: string;
        }>(
          `SELECT profile_id, model_role, credential_ref
           FROM uc_cognition_model_profiles WHERE credential_ref IS NOT NULL`,
        )) {
          acceptModelAccount(
            row.model_role === 'LLM' || row.model_role === 'EMBEDDING'
              ? modelProfileCredentialService(row.model_role)
              : '',
            row.credential_ref,
            row.profile_id,
            row.model_role,
          );
        }
        for (const row of db.all<{ service: string; account: string; owner_id: string }>(
          `SELECT service, account, owner_id FROM uc_credential_cleanup_operations
           WHERE owner_kind = 'MODEL_PROFILE'`,
        )) {
          acceptModelAccount(row.service, row.account, row.owner_id);
        }
      } finally {
        db.close();
      }
    } catch (error) {
      databaseUnreadable = true;
      if (retainedInstallationId === null) {
        failures.push({
          step: 'platform-credentials',
          message: `database is unreadable and no retained installation identity is available: ${error instanceof Error ? error.message : String(error)}`,
          recoveryAction: 'restore installation.identity.json or the database, then re-run uninstall',
        });
      }
    }
  }

  const identityMismatch = retainedInstallationId !== null && databaseInstallationId !== null &&
    retainedInstallationId !== databaseInstallationId;
  if (identityMismatch) {
    failures.push({
      step: 'installation-identity',
      message: `identity file names ${retainedInstallationId}, database names ${databaseInstallationId}`,
      recoveryAction: 'resolve the installation identity mismatch before retrying uninstall',
    });
  }

  const accounts = new Map<string, { service: string; account: string }>();
  const add = (service: string, account: string): void => {
    accounts.set(`${service}\u0000${account}`, { service, account });
  };
  const scopedAccount = bootstrapCredentialAccount(layout.dataDir);
  const bindingAccountByAgentType = new Map<string, string>(
    SUPPORTED_AGENT_CATALOG.list().map(({ agentType }) => [
      agentType,
      agentBindingCredentialAccount(layout.dataDir, agentType),
    ]),
  );
  const scopedBindingAccounts = new Set(bindingAccountByAgentType.values());
  add(CONTROL_CENTER_BOOTSTRAP_SERVICE, scopedAccount);
  add(CONNECTOR_BOOTSTRAP_SERVICE, scopedAccount);
  for (const agentType of installedAgentTypes) {
    add(AGENT_BINDING_CREDENTIAL_SERVICE, agentBindingCredentialAccount(layout.dataDir, agentType));
  }
  const scopedModelAccounts = new Set(
    databaseModelAccounts.map(({ service, account }) => `${service}\u0000${account}`),
  );

  for (const entry of registeredAccounts) {
    const ownedBootstrap =
      (entry.service === CONTROL_CENTER_BOOTSTRAP_SERVICE ||
        entry.service === CONNECTOR_BOOTSTRAP_SERVICE) &&
      entry.account === scopedAccount;
    const ownedBinding = entry.service === AGENT_BINDING_CREDENTIAL_SERVICE &&
      scopedBindingAccounts.has(entry.account);
    const ownedModel = scopedModelAccounts.has(`${entry.service}\u0000${entry.account}`);
    if (ownedBootstrap || ownedBinding || ownedModel) {
      add(entry.service, entry.account);
    } else {
      failures.push({
        step: 'installation-identity',
        message: `unrecognized credential account ${entry.service}/${entry.account}`,
        recoveryAction: 'repair the installation identity credential registry before retrying uninstall',
      });
    }
  }

  if (!identityMismatch && !databaseUnreadable) {
    for (const binding of databaseBindings) {
      const expectedAccount = bindingAccountByAgentType.get(binding.agentType);
      if (expectedAccount === binding.account) {
        add(AGENT_BINDING_CREDENTIAL_SERVICE, binding.account);
      } else {
        failures.push({
          step: 'installation-identity',
          message: `database binding for ${binding.agentType} contains an unrecognized credential account ${binding.account}`,
          recoveryAction: 'repair the binding credential ownership before retrying uninstall',
        });
      }
    }
    for (const entry of databaseModelAccounts) add(entry.service, entry.account);
  }

  for (const { service, account } of accounts.values()) {
    try {
      await credentials.delete(service, account);
      runtimeFiles.forgetCredentialAccount(service, account);
    } catch (error) {
      failures.push({
        step: 'platform-credentials',
        message: error instanceof Error ? error.message : String(error),
        recoveryAction: `resolve the exact ${credentialStoreLabel} entry ${service} / ${account}, then re-run uninstall`,
      });
    }
  }
}
