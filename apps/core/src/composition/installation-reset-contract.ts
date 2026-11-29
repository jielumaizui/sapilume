import type { CoreServiceController, CoreServiceDescriptor } from '@sapilume/agent-connector-bridge/core-service';
import type { HermesResetInstance } from '../adapters/hermes/hermes-cli.js';
import type { InstallationCredentialStore } from '../platform/platform-adapter.js';
import type { InstallLayout } from './install-layout.js';
import type { InstallationResetFile } from './installation-reset-files.js';
import type { InstallationResetService } from './installation-reset-service.js';
import type { CodexResetEffectKind, LifecycleExternalEffect, LifecycleExternalEffectRegistry } from './lifecycle-external-effects.js';

export interface InstallationResetOwners {
  readonly layout: InstallLayout;
  readonly defaultDataDir: string;
  readonly launcher: CoreServiceController & {
    restoreAfterReset?(descriptor: CoreServiceDescriptor, wasLoaded: boolean): Promise<void>;
  };
  readonly credentials: Pick<InstallationCredentialStore, 'isPresent' | 'delete'>;
  readonly legacyExternalEffects: LifecycleExternalEffectRegistry;
  readonly managedExternalEffects: LifecycleExternalEffectRegistry;
}

export interface InstallationResetCredentialRef {
  readonly service: string;
  readonly account: string;
}

export interface InstallationResetPlan {
  readonly schema: 'INSTALLATION_RESET_PLAN_V2';
  readonly dataDir: string;
  readonly rootIdentity: { readonly dev: string; readonly ino: string };
  readonly sourceFamily: 'retired-project-family' | 'sapilume-global-v1';
  readonly installationId: string;
  readonly files: readonly InstallationResetFile[];
  readonly totalBytes: number;
  readonly service: InstallationResetService;
  readonly externalEffects: readonly LifecycleExternalEffect[];
  readonly credentialRefs: readonly InstallationResetCredentialRef[];
  readonly hermesPlugin?: HermesResetInstance | null;
  readonly openClawPlugin?: string;
  readonly codexInstances?: Partial<Record<CodexResetEffectKind, string>>;
  readonly irreversibleBoundary: 'FIRST_NATIVE_EFFECT_REMOVAL_INTENT_OR_CREDENTIAL_DELETE_INTENT';
  readonly nextState: 'READY_FOR_FRESH_INSTALL';
  readonly planDigest: `sha256:${string}`;
  readonly recoveryDirectory: string;
  readonly stagingDirectory: string;
}
