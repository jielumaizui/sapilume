import { join } from 'node:path';
import type { CoreLaunchDescriptor, CoreLauncher } from '../platform/platform-adapter.js';

export interface CoreServiceUninstallFailure {
  readonly step: string;
  readonly message: string;
  readonly recoveryAction: string;
}

interface CoreServiceUninstallSupervision {
  liveRuntime(): Promise<{ readonly pid: number } | null>;
  waitUntilDown(expectedPid: number | null): Promise<void>;
}

export type CoreServiceInventoryStep = 'core-launch-agent' | 'core-windows-task';

export function coreServiceStep(launcher: CoreLauncher): CoreServiceInventoryStep {
  return launcher.serviceKind === 'windows-task' ? 'core-windows-task' : 'core-launch-agent';
}

export function coreStartRecoveryAction(
  launcher: CoreLauncher,
  dataDir: string,
  manualCoreMessage: string,
): string {
  if (launcher.serviceKind === 'windows-task') {
    return `Inspect Task Scheduler task ${launcher.definitionPath} (Last Run Result and History), run \`sapilume doctor\`, and ${manualCoreMessage}`;
  }
  return `Check ${join(dataDir, 'logs')}, run \`sapilume doctor\`, and ${manualCoreMessage}`;
}

/** Stops only an exact native service and the Core process attributed to it. */
export async function stopOwnedCoreService(
  launcher: CoreLauncher,
  supervision: CoreServiceUninstallSupervision,
  descriptor: CoreLaunchDescriptor,
  serviceStep: string,
): Promise<CoreServiceUninstallFailure | null> {
  let managedCorePid: number | null = null;
  try {
    const installed = launcher.readInstalledDefinition();
    const expected = launcher.renderDefinition(descriptor);
    const liveRuntime = await supervision.liveRuntime();
    if (liveRuntime !== null) {
      if (installed !== expected || !(await launcher.ownsRuntime(liveRuntime))) {
        throw new Error(
          `the live Core (pid ${liveRuntime.pid}) is not attributable to managed service ${launcher.serviceId}`,
        );
      }
      managedCorePid = liveRuntime.pid;
    }
    await launcher.unload(descriptor);
  } catch (error) {
    return {
      step: serviceStep,
      message: error instanceof Error ? error.message : String(error),
      recoveryAction: launcher.uninstallRecoveryAction(),
    };
  }
  try {
    await supervision.waitUntilDown(managedCorePid);
    return null;
  } catch (error) {
    return {
      step: 'core-stop',
      message: error instanceof Error ? error.message : String(error),
      recoveryAction: 'stop the running core process, then re-run `sapilume uninstall`',
    };
  }
}
