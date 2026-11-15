import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { installationBootstrapCredentialAccountV2 } from '../../packages/contracts/dist/credential-account.js';
import { DevelopmentFreshInstallMaterializer } from '../../apps/core/dist/composition/development-fresh-install-materializer.js';
import { acquireInstallationLifecycleLock } from '../../apps/core/dist/composition/installation-lifecycle-lock.js';
import { InstallationLifecycleStore } from '../../apps/core/dist/composition/installation-lifecycle-store.js';
import { resolveInstallLayout, resolveWindowsInstallLayout } from '../../apps/core/dist/composition/install-layout.js';
import { attestStableCoreActivation } from '../../apps/core/dist/composition/lifecycle-activation.js';
import { nativeLockDurability } from '../../apps/core/dist/composition/native-lock-durability.js';
import { CONNECTOR_BOOTSTRAP_SERVICE, CONTROL_CENTER_BOOTSTRAP_SERVICE } from '../../apps/core/dist/composition/control-center-credential.js';
import { secureNativeFiles } from '../../packages/agent-connector-bridge/dist/secure-native-files.js';
import { rootIdentityV1 } from '../../apps/core/dist/composition/root-identity-v1.js';
import { NODE_VERSION } from '../../scripts/node-toolchain-contract.mjs';

const REPOSITORY_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function e2eEnvironment(installationRoot) {
  const home = join(installationRoot, 'home');
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    CODEX_HOME: join(installationRoot, 'profiles', 'codex'),
    CLAUDE_CONFIG_DIR: join(installationRoot, 'profiles', 'claude'),
    OPENCODE_CONFIG_DIR: join(installationRoot, 'profiles', 'opencode'),
    HERMES_HOME: join(installationRoot, 'profiles', 'hermes'),
    CLINE_HOME: join(installationRoot, 'profiles', 'cline'),
    OPENCLAW_STATE_DIR: join(installationRoot, 'profiles', 'openclaw'),
    OPENCLAW_CONFIG_PATH: join(installationRoot, 'profiles', 'openclaw', 'openclaw.json'),
  };
}

export function resolveE2EInstallLayout(installationRoot) {
  const env = e2eEnvironment(installationRoot);
  return process.platform === 'win32' ? resolveWindowsInstallLayout(env, installationRoot) : resolveInstallLayout(env, installationRoot);
}

export class E2ECoreService {
  serviceKind = process.platform === 'win32' ? 'windows-task' : 'macos-launch-agent';
  serviceId = 'com.sapilume.e2e.core';

  constructor(layout) {
    this.definitionPath = layout.coreServiceDefinitionPath;
  }

  renderDefinition() {
    return 'sapilume-e2e-owned-core';
  }
  readInstalledDefinition() {
    return 'sapilume-e2e-owned-core';
  }
  install() {
    return Promise.resolve();
  }
  kickstart() {
    return Promise.resolve();
  }
  unload() {
    return Promise.resolve();
  }
  removeDefinition() {}
  uninstall() {
    return Promise.resolve();
  }
  isLoaded() {
    return Promise.resolve(true);
  }
  loadedPid() {
    return Promise.resolve(process.pid);
  }
  ownsRuntime() {
    return Promise.resolve(true);
  }
  uninstallRecoveryAction() {
    return 'sapilume-e2e-owned-core';
  }
}

function serviceDescriptor(layout) {
  return {
    programArguments: [process.execPath],
    environment: {},
    stdoutPath: layout.stdoutPath,
    stderrPath: layout.stderrPath,
  };
}

function materializer(layout) {
  const platform = process.platform === 'win32' ? 'win32' : 'darwin';
  if (!['x64', 'arm64'].includes(process.arch)) throw new Error('E2E_INSTALL_ARCH_UNSUPPORTED');
  const developmentExecutable = join(REPOSITORY_ROOT, 'apps', 'core', 'dist', 'development-executable');
  return new DevelopmentFreshInstallMaterializer(layout, {
    executableRoot: developmentExecutable,
    runtimeRoot: join(REPOSITORY_ROOT, 'apps', 'core', 'dist', 'stable-runtime'),
    stableLauncherPath: join(REPOSITORY_ROOT, 'apps', 'core', 'dist', 'stable-launcher.cjs'),
    nodeVersion: NODE_VERSION,
    platform,
    arch: process.arch,
    migrationsDir: join(developmentExecutable, 'db', 'global-migrations'),
  });
}

async function createCredentialRefs(credentials, installationId) {
  const account = installationBootstrapCredentialAccountV2(installationId);
  const refs = [
    { service: CONNECTOR_BOOTSTRAP_SERVICE, account },
    { service: CONTROL_CENTER_BOOTSTRAP_SERVICE, account },
  ].sort((left, right) => Buffer.compare(Buffer.from(left.service), Buffer.from(right.service)));
  for (const ref of refs) {
    if ((await credentials.read(ref.service, ref.account)) !== null) {
      throw new Error('E2E_INSTALL_CREDENTIAL_PREEXISTS');
    }
    await credentials.create(ref.service, ref.account, randomBytes(32).toString('base64url'));
  }
  return refs;
}

export async function acquireE2EInstalledCore({ installationRoot, requestedPort, credentials }) {
  const layout = resolveE2EInstallLayout(installationRoot);
  mkdirSync(layout.controlRoot, { recursive: true, mode: 0o700 });
  const baton = acquireInstallationLifecycleLock(layout.controlRoot, 'CORE', nativeLockDurability);
  try {
    const store = new InstallationLifecycleStore(layout.lifecycleStorePath);
    let payload = store.read();
    if (payload === null) {
      if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65_535) {
        throw new Error('E2E_INSTALL_PORT_REQUIRED');
      }
      const installationId = randomUUID();
      // This fixture synthesizes an ACTIVE store; it explicitly owns these test-only parents.
      const preparedParents = Object.fromEntries(
        Object.entries({
          control: layout.controlRoot,
          executable: join(layout.generationsRoot, 'executable'),
          data: join(layout.generationsRoot, 'data'),
          runtime: join(layout.controlRoot, 'runtime'),
          launcher: join(layout.controlRoot, 'launcher'),
          operations: join(layout.controlRoot, 'operations'),
        }).map(([key, path]) => {
          secureNativeFiles.ensureOwnerOnlyDirectory(path);
          return [key, rootIdentityV1(path, (detail) => new Error(detail))];
        }),
      );
      const prepared = await materializer(layout).prepare({
        preparedParents,
        installationId,
        controlCenterPort: requestedPort,
        pairId: randomUUID(),
        executableGenerationId: randomUUID(),
        dataGenerationId: randomUUID(),
        activePairBindingId: randomUUID(),
      });
      const credentialRefs = await createCredentialRefs(credentials, installationId);
      const service = new E2ECoreService(layout);
      const descriptor = serviceDescriptor(layout);
      const definitionDigest = createHash('sha256')
        .update(Buffer.from(service.renderDefinition(descriptor), 'utf8'))
        .digest('hex');
      store.create(
        {
          schema: 'INSTALLATION_LIFECYCLE_STORE',
          storeVersion: 2,
          launcherControl: {
            schema: 'STABLE_LAUNCHER_STORE_PROJECTION_V1',
            storeRevision: 0,
            installationId,
            operationalHealth: 'HEALTHY',
            applicationBarrier: { mode: 'OPEN', revision: 0, reason: 'e2e installed', sinceMs: Date.now() },
            activePairRevision: 0,
            controlCenterPort: requestedPort,
            stableRuntime: prepared.stableRuntime,
            stableLauncher: prepared.stableLauncher,
            installationState: { mode: 'ACTIVE', activePair: prepared.pair, retainedDataGeneration: null },
            launcherView: null,
            operationControl: null,
          },
          coordinatorPayload: {
            schema: 'INSTALLATION_LIFECYCLE_COORDINATOR_V2',
            createdAtMs: Date.now(),
            roots: {
              installationRoot: layout.installationRoot,
              controlRoot: layout.controlRoot,
              managedOutputRoot: layout.managedOutputRoot,
              generationsRoot: layout.generationsRoot,
              operationsRoot: join(layout.controlRoot, 'operations'),
            },
            serviceRef: {
              serviceKind: service.serviceKind,
              serviceId: service.serviceId,
              definitionPath: service.definitionPath,
              definitionDigest,
            },
            credentialRefs,
            externalAssets: prepared.externalAssets,
            externalEffects: [],
            currentOperation: null,
            terminalReceipts: [],
          },
        },
        baton,
      );
      payload = store.migrateV2ToV3(0, baton);
    }
    if (payload.launcherControl.installationState.mode !== 'ACTIVE') {
      throw new Error('E2E_INSTALL_ACTIVE_PAIR_ABSENT');
    }
    if (requestedPort !== undefined && payload.launcherControl.controlCenterPort !== requestedPort) {
      throw new Error('E2E_INSTALL_PORT_DRIFT');
    }
    const pair = payload.launcherControl.installationState.activePair;
    if (!existsSync(pair.dataDir) || !existsSync(pair.executableRoot)) throw new Error('E2E_INSTALL_GENERATION_ABSENT');
    const service = new E2ECoreService(layout);
    const descriptor = serviceDescriptor(layout);
    return {
      dataDir: pair.dataDir,
      layout,
      store,
      lifecycle: {
        installationRoot: layout.installationRoot,
        controlRoot: layout.controlRoot,
        storePath: layout.lifecycleStorePath,
        installationId: payload.launcherControl.installationId,
        controlCenterPort: payload.launcherControl.controlCenterPort,
        pair,
        baton,
        activate: ({ uiRoot }) => {
          const current = store.read();
          const launchAttemptToken = current?.launcherControl.launcherView?.launchAttempt?.attemptId ?? null;
          const activePair = current?.launcherControl.installationState.mode === 'ACTIVE' ? current.launcherControl.installationState.activePair : pair;
          return attestStableCoreActivation({
            storePath: layout.lifecycleStorePath,
            generationsRoot: layout.generationsRoot,
            baton,
            pair: activePair,
            launchAttemptToken,
            uiRoot,
            nowMs: Date.now(),
            service,
            serviceDescriptor: descriptor,
          });
        },
      },
      release: () => baton.release(),
    };
  } catch (error) {
    if (baton.isHeld()) baton.release();
    throw error;
  }
}
