import { WorkBuddyInstaller, type WorkBuddyInstallationPaths } from './workbuddy-installation.js';
import type { WorkBuddyHookProbe, WorkBuddyHookStatus } from './workbuddy-observation.js';

export class FileWorkBuddyHookProbe implements WorkBuddyHookProbe {
  constructor(private readonly paths: WorkBuddyInstallationPaths) {}
  async probeWorkBuddyHooks(): Promise<WorkBuddyHookStatus> {
    try {
      const installer = new WorkBuddyInstaller(this.paths);
      const ownership = installer.queryHooks();
      return {
        configured: ownership === 'EXACT',
        definitionDigest: ownership === 'EXACT' ? installer.hookDefinition().definitionDigest : null,
        ownership,
        error: null,
      };
    } catch {
      return { configured: false, definitionDigest: null, error: 'WORKBUDDY_CONFIG_UNREADABLE' };
    }
  }
}
