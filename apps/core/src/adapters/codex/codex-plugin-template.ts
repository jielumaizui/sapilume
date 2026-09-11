import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODEX_COMPATIBILITY_POLICY } from './codex-observation.js';
import type { CodexPlatformPolicy } from './codex-platform-policy.js';

export interface CodexPluginLayout {
  readonly templatesDir: string;
  readonly nodePath: string;
  readonly bridgeMainPath: string;
  readonly pluginVersion?: string;
}

const PLACEHOLDERS = {
  __SAPILUME_NODE__: (layout: CodexPluginLayout) => layout.nodePath,
  __SAPILUME_BRIDGE_MAIN__: (layout: CodexPluginLayout) => layout.bridgeMainPath,
  __SAPILUME_PLUGIN_VERSION__: (layout: CodexPluginLayout) => layout.pluginVersion ?? CODEX_COMPATIBILITY_POLICY.expectedPluginVersion,
} as const;

export function readCodexPluginTemplate(
  sourceRelative: 'marketplace.json' | 'plugin.json' | 'mcp.json' | 'hooks.json',
  layout: CodexPluginLayout,
  platformPolicy?: CodexPlatformPolicy,
): string {
  let content = readFileSync(join(layout.templatesDir, sourceRelative), 'utf8');
  for (const [placeholder, resolveValue] of Object.entries(PLACEHOLDERS)) {
    // Placeholders occupy JSON string literals, including Windows paths.
    content = content.replaceAll(placeholder, JSON.stringify(resolveValue(layout)).slice(1, -1));
  }
  if (sourceRelative !== 'hooks.json' || platformPolicy?.pluginHookCommand('').commandWindows === undefined) return content;
  const document = JSON.parse(content) as { hooks?: Record<string, Array<{ hooks?: Array<Record<string, unknown>> }>> };
  if (typeof document.hooks !== 'object' || document.hooks === null) throw new Error('hooks template is malformed');
  for (const groups of Object.values(document.hooks)) {
    if (!Array.isArray(groups)) throw new Error('hooks template is malformed');
    for (const group of groups) {
      if (!Array.isArray(group.hooks)) throw new Error('hooks template is malformed');
      for (const hook of group.hooks) {
        if (hook['type'] !== 'command' || typeof hook['command'] !== 'string' || hook['commandWindows'] !== undefined) {
          throw new Error('hooks template is malformed');
        }
        Object.assign(hook, platformPolicy.pluginHookCommand(hook['command']));
      }
    }
  }
  return JSON.stringify(document);
}
