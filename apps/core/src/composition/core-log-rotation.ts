import { renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';

/**
 * Bounds launchd-captured core logs at process start, including crash loops.
 * Permission, type, and rename failures remain visible to the startup owner.
 */
export function rotateCoreLogs(dataDir: string): void {
  for (const name of ['core.stdout.log', 'core.stderr.log']) {
    const path = join(dataDir, 'logs', name);
    try {
      if (statSync(path).size > config.coreLogMaxBytes.value) renameSync(path, `${path}.prev`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
