import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { assertNonSymlinkDirectory, readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import {
  CLAUDE_CODE_HOOK_EVENTS,
  type ClaudeCodeHookExpectation,
  claudeCodeHookDefinitionDigest,
  isClaudeCodeSapilumeHookEntry,
  isExpectedClaudeCodeHook,
} from './claude-code-hook-definition.js';
import type { ClaudeCodeHookProbe, ClaudeCodeHookStatus } from './claude-code-observation.js';

export type { ClaudeCodeHookExpectation } from './claude-code-hook-definition.js';

/** Read-only probe for the exact Hook entries owned by this adapter. */
export class FileClaudeCodeHookProbe implements ClaudeCodeHookProbe {
  constructor(
    private readonly claudeDir: string = process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'),
    private readonly expectation?: ClaudeCodeHookExpectation,
  ) {}

  probeClaudeCodeHooks(): Promise<ClaudeCodeHookStatus> {
    try {
      assertNonSymlinkDirectory(this.claudeDir);
      const settingsPath = join(this.claudeDir, 'settings.json');
      let content: string;
      try {
        if (!existsSync(settingsPath)) {
          return Promise.resolve({ configured: false, definitionDigest: null, ownership: 'ABSENT', error: null });
        }
        content = readUtf8RegularFileNoFollow(settingsPath, 4 * 1024 * 1024).content;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return Promise.resolve({ configured: false, definitionDigest: null, ownership: 'ABSENT', error: null });
        }
        throw error;
      }
      const parsed: unknown = JSON.parse(content);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return Promise.resolve({
          configured: false,
          definitionDigest: null,
          error: 'Claude Code settings must be an object',
        });
      }
      if (this.expectation === undefined || !isAbsolute(this.expectation.nodePath) || !isAbsolute(this.expectation.bridgeMainPath)) {
        return Promise.resolve({
          configured: false,
          definitionDigest: null,
          error: 'Hook expectation requires absolute runtime paths',
        });
      }
      const hooks = (parsed as Record<string, unknown>)['hooks'];
      if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) {
        return Promise.resolve({ configured: false, definitionDigest: null, ownership: 'ABSENT', error: null });
      }
      const eventStates = CLAUDE_CODE_HOOK_EVENTS.map((event) => {
        const entries = (hooks as Record<string, unknown>)[event];
        const ownedEntries = Array.isArray(entries) ? entries.filter((entry) => isClaudeCodeSapilumeHookEntry(entry, this.expectation!)) : [];
        return {
          ownedEntryCount: ownedEntries.length,
          exact:
            Array.isArray(entries) &&
            ownedEntries.length === 1 &&
            entries.filter((entry) => isExpectedClaudeCodeHook(entry, this.expectation!, event)).length === 1,
        };
      });
      const ownedEntryCount = eventStates.reduce((total, event) => total + event.ownedEntryCount, 0);
      const configured = eventStates.every((event) => event.exact);
      return Promise.resolve({
        configured,
        definitionDigest: configured ? claudeCodeHookDefinitionDigest(this.expectation) : null,
        ownership: configured ? 'EXACT' : ownedEntryCount === 0 ? 'ABSENT' : 'PARTIAL_CONFLICT',
        error: null,
      });
    } catch (error) {
      return Promise.resolve({
        configured: false,
        definitionDigest: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
