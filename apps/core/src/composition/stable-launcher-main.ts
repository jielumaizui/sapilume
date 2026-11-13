import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireInstallationLifecycleLock, type InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { attestStableLaunchArtifacts } from './stable-launcher-attestation.js';
import { readStableLauncherStoreFile, writeStableLauncherStoreFile } from './stable-launcher-files.js';
import { applyStableLauncherTransition, decideStableLaunch } from './stable-launcher-store.js';
import { stableLauncherPlatformPolicyForPair, type StableLauncherPlatformPolicy } from './stable-launcher-platform-policy.js';
import type { InstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import type { ProcessDirectoryLockDurability } from './process-directory-lock.js';
import { cleanupAndRethrow } from '../support/resource-cleanup.js';

type LauncherControl = InstallationLifecyclePayload['launcherControl'];
type ActivePair = Extract<LauncherControl['installationState'], { mode: 'ACTIVE' }>['activePair'];

function stableNativeDurability(input: {
  readonly installationRoot: string;
  readonly launcherPath: string;
  readonly control: LauncherControl;
  readonly policy: StableLauncherPlatformPolicy;
}): ProcessDirectoryLockDurability {
  if (input.control.installationState.mode !== 'ACTIVE') throw new Error('STABLE_LAUNCHER_ACTIVE_PAIR_REQUIRED');
  const activePair = input.control.installationState.activePair;
  attestStableLaunchArtifacts({ installationRoot: input.installationRoot, launcherPath: input.launcherPath, control: input.control, pair: activePair });
  const addonPath = join(activePair.executableRoot, 'build', 'Release', 'secure_files.node');
  const loaded = createRequire(resolve(input.launcherPath))(addonPath) as Partial<ProcessDirectoryLockDurability>;
  return input.policy.nativeDurability(loaded);
}

function installationRootArgument(argv: readonly string[]): string {
  const index = argv.indexOf('--installation-root');
  const value = index < 0 ? undefined : argv[index + 1];
  if (value === undefined || !isAbsolute(value)) throw new Error('STABLE_LAUNCHER_INSTALLATION_ROOT_REQUIRED');
  return realpathSync.native(resolve(value));
}

export function inspectStableLaunch(argv: readonly string[]): ReturnType<typeof decideStableLaunch> {
  const installationRoot = installationRootArgument(argv);
  const storePath = join(installationRoot, 'control', 'installation-lifecycle.json');
  const store = readStableLauncherStoreFile(storePath);
  return decideStableLaunch(store.launcherControl);
}

interface StableCoreModule {
  startStableCore(
    input: {
      pair: unknown;
      applicationBarrier: unknown;
      operationToken: string | null;
      launchAttemptToken: string | null;
    },
    baton: InstallationLifecycleLockBaton,
  ): Promise<void>;
}

async function runStableLaunch(argv: readonly string[]): Promise<void> {
  const installationRoot = installationRootArgument(argv);
  const controlRoot = join(installationRoot, 'control');
  const storePath = join(controlRoot, 'installation-lifecycle.json');
  const initial = readStableLauncherStoreFile(storePath);
  const initialDecision = decideStableLaunch(initial.launcherControl);
  if (
    initialDecision.action === 'NOT_INSTALLED_DATA_RETAINED' ||
    initialDecision.action === 'NOT_INSTALLED_DATA_DELETED' ||
    initialDecision.action === 'BARRIER_CLOSED_NO_ACTIVATION' ||
    initialDecision.action === 'REPAIR_REQUIRED_HOLD'
  )
    return;
  const launcherPath = process.argv[1];
  if (launcherPath === undefined) throw new Error('STABLE_LAUNCHER_PATH_UNAVAILABLE');
  if (initial.launcherControl.installationState.mode !== 'ACTIVE') throw new Error('STABLE_LAUNCHER_ACTIVE_PAIR_REQUIRED');
  const policy = stableLauncherPlatformPolicyForPair(initial.launcherControl.installationState.activePair.platform);
  const durability = stableNativeDurability({ installationRoot, launcherPath, control: initial.launcherControl, policy });
  const baton = acquireInstallationLifecycleLock(controlRoot, 'CORE', durability);
  let failed = false;
  try {
    const start = async (pair: ActivePair, control: LauncherControl, launchAttemptToken: string | null): Promise<void> => {
      attestStableLaunchArtifacts({ installationRoot, launcherPath, control, pair });
      const entrypoint = resolve(pair.executableRoot, pair.entrypointRelative);
      if (!entrypoint.startsWith(`${resolve(pair.executableRoot)}${sep}`)) throw new Error('STABLE_LAUNCHER_ENTRYPOINT_ESCAPE');
      const loaded = (await import(pathToFileURL(entrypoint).href)) as Partial<StableCoreModule>;
      attestStableLaunchArtifacts({ installationRoot, launcherPath, control, pair });
      if (typeof loaded.startStableCore !== 'function') throw new Error('STABLE_CORE_BOOTSTRAP_EXPORT_MISSING');
      await loaded.startStableCore(
        {
          pair,
          applicationBarrier: control.applicationBarrier,
          operationToken: control.operationControl?.operationId ?? null,
          launchAttemptToken,
        },
        baton,
      );
    };
    for (let step = 0; step < 8; step += 1) {
      const store = readStableLauncherStoreFile(storePath);
      const control = store.launcherControl;
      const decision = decideStableLaunch(control);
      if (
        decision.action === 'NOT_INSTALLED_DATA_RETAINED' ||
        decision.action === 'NOT_INSTALLED_DATA_DELETED' ||
        decision.action === 'BARRIER_CLOSED_NO_ACTIVATION' ||
        decision.action === 'REPAIR_REQUIRED_HOLD'
      )
        return;
      if (decision.action === 'HOLD_TRANSITION') {
        const transition = control.launcherView?.activationPhase === 'PREPARED' ? policy.preparedTransition(control) : 'ACTIVATE_TARGET';
        writeStableLauncherStoreFile(storePath, control.storeRevision, applyStableLauncherTransition({ control, transition, nowMs: Date.now() }), baton);
        continue;
      }
      if (decision.action === 'WRITE_TARGET_INTENT' || decision.action === 'WRITE_PREVIOUS_INTENT') {
        const attemptId = randomUUID();
        const written = writeStableLauncherStoreFile(
          storePath,
          control.storeRevision,
          applyStableLauncherTransition({
            control,
            transition: decision.action,
            nowMs: Date.now(),
            attemptId,
          }),
          baton,
        );
        await start(decision.pair, written.launcherControl, attemptId);
        return;
      }
      if (decision.action === 'TARGET_HARD_CRASH_ROLLBACK' || decision.action === 'TARGET_HARD_CRASH_REPAIR_REQUIRED') {
        writeStableLauncherStoreFile(
          storePath,
          control.storeRevision,
          applyStableLauncherTransition({ control, transition: 'HANDLE_TARGET_HARD_CRASH', nowMs: Date.now() }),
          baton,
        );
        continue;
      }
      if (decision.action === 'SWITCH_TO_PREVIOUS') {
        writeStableLauncherStoreFile(
          storePath,
          control.storeRevision,
          applyStableLauncherTransition({ control, transition: 'SWITCH_TO_PREVIOUS', nowMs: Date.now() }),
          baton,
        );
        continue;
      }
      if (decision.action === 'PREVIOUS_HARD_CRASH_REPAIR_REQUIRED') {
        writeStableLauncherStoreFile(
          storePath,
          control.storeRevision,
          applyStableLauncherTransition({ control, transition: 'HANDLE_PREVIOUS_HARD_CRASH', nowMs: Date.now() }),
          baton,
        );
        return;
      }
      if (decision.action !== 'START_ACTIVE') throw new Error('STABLE_LAUNCHER_DECISION_UNREACHABLE');
      await start(decision.pair, control, null);
      return;
    }
    throw new Error('STABLE_LAUNCHER_TRANSITION_BOUND_EXCEEDED');
  } catch (error) {
    failed = true;
    cleanupAndRethrow(error, 'stable launch and lock release failed', policy.releaseBatonAfterLaunch(true) ? [() => baton.release()] : []);
  } finally {
    if (policy.releaseBatonAfterLaunch(failed)) baton.release();
  }
}

if (typeof require !== 'undefined' && require.main === module) {
  (async () => {
    if (process.argv.includes('--dry-read')) {
      process.stdout.write(`${JSON.stringify({ action: inspectStableLaunch(process.argv.slice(2)).action })}\n`);
    } else {
      await runStableLaunch(process.argv.slice(2));
    }
  })().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
