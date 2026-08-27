import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const RETIRED_WINDOWS_OWNER_PATHS = Object.freeze([
  'apps/core/src/composition/cline-plugin-lifecycle.ts',
  'apps/core/src/composition/core-service-uninstall.ts',
  'apps/core/src/composition/external-change-inventory.ts',
  'apps/core/src/composition/hermes-plugin-lifecycle.ts',
  'apps/core/src/composition/installer-opencode-plugin.test.ts',
  'apps/core/src/composition/installer.ts',
  'apps/core/src/composition/openclaw-plugin-lifecycle.ts',
  'apps/core/src/composition/opencode-plugin-lifecycle.ts',
]);

export function requireReadOnlyWorkflowPermissions(source, expectedBlocks, detail, fail) {
  const lines = source.split('\n');
  let blocks = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const start = /^(\s*)permissions:\s*$/u.exec(lines[index]);
    if (start === null) continue;
    blocks += 1;
    const indent = start[1].length;
    const entries = [];
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue;
      const currentIndent = line.length - line.trimStart().length;
      if (currentIndent <= indent) {
        index -= 1;
        break;
      }
      entries.push(line.trim());
    }
    if (entries.length !== 1 || entries[0] !== 'contents: read') fail(detail);
  }
  if (blocks !== expectedBlocks) fail(detail);
}

export function workflowTriggerPathExists(root, pattern) {
  const wildcard = pattern.search(/[*?]/u);
  if (wildcard < 0) return existsSync(join(root, pattern));
  const prefix = pattern.slice(0, wildcard).replace(/\/$/u, '');
  if (existsSync(join(root, prefix))) return true;
  const parent = dirname(prefix);
  const leafPrefix = prefix.slice(parent.length + (parent === '.' ? 0 : 1));
  const absoluteParent = join(root, parent);
  return existsSync(absoluteParent) && readdirSync(absoluteParent, { encoding: 'utf8' }).some((name) => name.startsWith(leafPrefix));
}
