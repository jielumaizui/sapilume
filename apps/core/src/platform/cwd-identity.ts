import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Produces the filesystem identity of a connector-reported current working
 * directory. macOS exposes /tmp through a /private/tmp symlink, while CLI
 * processes may report either spelling for the same directory. Existing
 * paths therefore use realpath; a path that no longer exists keeps its
 * lexical absolute identity so resolution never invents a target.
 */
export function canonicalizeCwdIdentity(cwd: string): string {
  const lexical = resolve(cwd);
  try {
    return realpathSync.native(lexical);
  } catch {
    return lexical;
  }
}
