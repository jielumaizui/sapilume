import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { assertNonSymlinkDirectory, readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { type ClaudeCodeHookExpectation, claudeCodeHookDefinitionDigest, claudeCodeHookOwnership } from './claude-code-hook-definition.js';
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
        if (process.platform !== 'win32' && !existsSync(settingsPath)) {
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
      const ownership = claudeCodeHookOwnership(hooks, this.expectation);
      const configured = ownership === 'EXACT';
      return Promise.resolve({
        configured,
        definitionDigest: configured ? claudeCodeHookDefinitionDigest(this.expectation) : null,
        ownership,
        error: null,
      });
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        return Promise.resolve({ configured: false, definitionDigest: null, ownership: 'ABSENT', error: null });
      }
      return Promise.resolve({
        configured: false,
        definitionDigest: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
