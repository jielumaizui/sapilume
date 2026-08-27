import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { OfficeParseWorkerPool } from '../modules/source-evidence/office-worker-pool.js';
import { WindowsOfficeParseWorkerPool } from '../modules/source-evidence/windows-office-worker-pool.js';
import { defaultWindowsOfficeSandboxLauncherPath } from './paths.js';

export function createOfficeParseWorkerPool(dataDir: string): OfficeParseWorkerPool | WindowsOfficeParseWorkerPool {
  if (process.platform !== 'win32') return new OfficeParseWorkerPool({ tempDir: join(dataDir, 'office-parse-staging') });
  return new WindowsOfficeParseWorkerPool({
    tempDir: join(dataDir, 'office-parse-staging'),
    sandbox: {
      launcherPath: defaultWindowsOfficeSandboxLauncherPath,
      createProfile: (profileName, workspacePath) => secureNativeFiles.createWindowsOfficeSandboxProfile(profileName, workspacePath),
      assertWorkspace: (profileName, workspacePath) => secureNativeFiles.assertWindowsOfficeSandboxWorkspace(profileName, workspacePath),
      pinLauncher: (pid) => secureNativeFiles.pinWindowsOfficeSandboxProcess(pid, process.pid, defaultWindowsOfficeSandboxLauncherPath),
      settleLauncher: (handle, timeoutMs) => secureNativeFiles.settleWindowsOfficeSandboxProcess(handle, timeoutMs) !== null,
      terminateLauncher: (handle, profileName) => secureNativeFiles.terminateWindowsOfficeSandboxProcess(handle, profileName),
      deleteProfile: (profileName, workspacePath) => secureNativeFiles.deleteWindowsOfficeSandboxProfile(profileName, workspacePath),
    },
  });
}
