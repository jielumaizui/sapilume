import { createHash } from 'node:crypto';
import { canonicalJson } from '../../support/canonical-json.js';

export type ClaudeCodeHookEvent = 'SessionStart' | 'UserPromptSubmit' | 'SessionEnd';

export interface ClaudeCodeHookExpectation {
  readonly nodePath: string;
  readonly bridgeMainPath: string;
}

const HOOK_TIMEOUT_MS: Record<ClaudeCodeHookEvent, number> = {
  SessionStart: 10,
  UserPromptSubmit: 10,
  SessionEnd: 3,
};

export function claudeCodeHookCommand(expectation: ClaudeCodeHookExpectation): string {
  return `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`;
}

export function claudeCodeExpectedHook(expectation: ClaudeCodeHookExpectation, event: ClaudeCodeHookEvent): unknown {
  return {
    hooks: [{ type: 'command', command: claudeCodeHookCommand(expectation), timeout: HOOK_TIMEOUT_MS[event] }],
  };
}

/** The exact entry shape that belongs to this installation, including repairable drift. */
export function isClaudeCodeSapilumeHookEntry(value: unknown, expectation: ClaudeCodeHookExpectation): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const hooks = (value as Record<string, unknown>)['hooks'];
  if (!Array.isArray(hooks)) return false;
  return hooks.some(
    (hook) =>
      typeof hook === 'object' && hook !== null && !Array.isArray(hook) && (hook as Record<string, unknown>)['command'] === claudeCodeHookCommand(expectation),
  );
}

/** Remove only this installation's command, retaining a user's shared matcher. */
export function withoutClaudeCodeSapilumeHookCommand(value: unknown, expectation: ClaudeCodeHookExpectation): unknown | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const entry = value as Record<string, unknown>;
  const hooks = entry['hooks'];
  if (!Array.isArray(hooks)) return value;
  const command = claudeCodeHookCommand(expectation);
  const retained = hooks.filter(
    (hook) => typeof hook !== 'object' || hook === null || Array.isArray(hook) || (hook as Record<string, unknown>)['command'] !== command,
  );
  if (retained.length === hooks.length) return value;
  if (retained.length === 0) return null;
  return { ...entry, hooks: retained };
}

export function isExpectedClaudeCodeHook(value: unknown, expectation: ClaudeCodeHookExpectation, event: ClaudeCodeHookEvent): boolean {
  return canonicalJson(value) === canonicalJson(claudeCodeExpectedHook(expectation, event));
}

export function claudeCodeHookDefinitionDigest(expectation: ClaudeCodeHookExpectation): string {
  return `sha256:${createHash('sha256')
    .update(
      canonicalJson({
        SessionStart: claudeCodeExpectedHook(expectation, 'SessionStart'),
        UserPromptSubmit: claudeCodeExpectedHook(expectation, 'UserPromptSubmit'),
        SessionEnd: claudeCodeExpectedHook(expectation, 'SessionEnd'),
      }),
      'utf8',
    )
    .digest('hex')}`;
}

export const CLAUDE_CODE_HOOK_EVENTS: readonly ClaudeCodeHookEvent[] = ['SessionStart', 'UserPromptSubmit', 'SessionEnd'];
