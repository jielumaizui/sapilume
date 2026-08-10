import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/connector-contract';
import {
  agentBindingCredentialAccount,
  bootstrapCredentialAccount,
} from '@sapilume/contracts/credential-account';
import { openDatabase } from '../adapters/sqlite/database.js';
import { SqliteInstallationRepository } from '../adapters/sqlite/installation-repository.js';
import { config } from '../config.js';
import { SUPPORTED_AGENT_CATALOG } from '../gateway/local-agent-gateway/catalog.js';
import type { SecureCredentialStore } from '../platform/platform-adapter.js';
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
  let databaseBindingAccounts: string[] = [];
  let databaseUnreadable = false;
  const dbPath = join(layout.dataDir, 'sapilume.db');
  if (existsSync(dbPath)) {
    try {
      const db = openDatabase(dbPath, config.sqliteBusyTimeoutMs.value);
      try {
        databaseInstallationId = new SqliteInstallationRepository(db).get()?.installationId ?? null;
        databaseBindingAccounts = db
          .all<{ keychain_account: string }>(
            'SELECT DISTINCT keychain_account FROM uc_local_agent_bindings',
          )
          .map((row) => row.keychain_account);
      } finally {
        db.close();
      }
    } catch (error) {
      databaseUnreadable = true;
      if (retainedInstallationId === null) {
        failures.push({
          step: 'keychain-credentials',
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
  const scopedBindingAccounts = new Set(
    SUPPORTED_AGENT_CATALOG.map((descriptor) =>
      agentBindingCredentialAccount(layout.dataDir, descriptor.agentType)),
  );
  add(CONTROL_CENTER_BOOTSTRAP_SERVICE, scopedAccount);
  add(CONNECTOR_BOOTSTRAP_SERVICE, scopedAccount);
  for (const account of scopedBindingAccounts) add(AGENT_BINDING_CREDENTIAL_SERVICE, account);

  for (const entry of registeredAccounts) {
    const ownedBootstrap =
      (entry.service === CONTROL_CENTER_BOOTSTRAP_SERVICE ||
        entry.service === CONNECTOR_BOOTSTRAP_SERVICE) &&
      entry.account === scopedAccount;
    const ownedBinding = entry.service === AGENT_BINDING_CREDENTIAL_SERVICE &&
      scopedBindingAccounts.has(entry.account);
    if (ownedBootstrap || ownedBinding) {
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
    for (const account of databaseBindingAccounts) {
      if (scopedBindingAccounts.has(account)) {
        add(AGENT_BINDING_CREDENTIAL_SERVICE, account);
      } else {
        failures.push({
          step: 'installation-identity',
          message: `database contains an unrecognized binding credential account ${account}`,
          recoveryAction: 'repair the binding credential ownership before retrying uninstall',
        });
      }
    }
  }

  for (const { service, account } of accounts.values()) {
    try {
      await credentials.delete(service, account);
      runtimeFiles.forgetCredentialAccount(service, account);
    } catch (error) {
      failures.push({
        step: 'keychain-credentials',
        message: error instanceof Error ? error.message : String(error),
        recoveryAction: `security delete-generic-password -s ${service} -a ${account}`,
      });
    }
  }
}
