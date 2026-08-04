import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PlatformAdapter } from './platform-adapter.js';

const execFileAsync = promisify(execFile);

/**
 * macOS reference Platform Adapter. Browser handoff may include the core's
 * short-lived, one-time bootstrap fragment; long-lived credentials and
 * cookies never cross this seam. Startup items are intentionally not
 * registered here; that is the F0-11 launcher adapter.
 */
export class MacosPlatformAdapter implements PlatformAdapter {
  readonly kind = 'macos';

  defaultDataDir(): string {
    return join(homedir(), 'Library', 'Application Support', 'Sapilume');
  }

  async openBrowser(url: string): Promise<void> {
    await execFileAsync('open', [url]);
  }
}
