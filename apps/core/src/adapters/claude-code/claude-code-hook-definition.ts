import { createHash } from 'node:crypto';
import { canonicalJson } from '../../support/canonical-json.js';

export type ClaudeCodeHookEvent = 'SessionStart' | 'UserPromptSubmit' | 'Stop' | 'SessionEnd';

export interface ClaudeCodeHookExpectation {
  readonly nodePath: string;
  readonly bridgeMainPath: string;
}

const HOOK_TIMEOUT_MS: Record<ClaudeCodeHookEvent, number> = {
  SessionStart: 10,
  UserPromptSubmit: 10,
  Stop: 10,
  SessionEnd: 3,
};

export function claudeCodeExpectedHook(expectation: ClaudeCodeHookExpectation, event: ClaudeCodeHookEvent): unknown {
  return {
    hooks: [{ type: 'command', command: expectation.nodePath, args: [expectation.bridgeMainPath, '--hook'], timeout: HOOK_TIMEOUT_MS[event] }],
  };
}

export function isClaudeCodeSapilumeHookCommand(value: unknown, expectation: ClaudeCodeHookExpectation): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const hook = value as Record<string, unknown>;
  // Recognize the exact retired shell signature only to remove it during repair.
  // New hooks always use Claude's direct argv contract.
  if (hook['args'] === undefined && hook['command'] === `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`) return true;
  const args = hook['args'];
  return hook['command'] === expectation.nodePath && Array.isArray(args) && args.length === 2 && args[0] === expectation.bridgeMainPath && args[1] === '--hook';
}

/** The exact entry shape that belongs to this installation, including repairable drift. */
export function isClaudeCodeSapilumeHookEntry(value: unknown, expectation: ClaudeCodeHookExpectation): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const hooks = (value as Record<string, unknown>)['hooks'];
  return Array.isArray(hooks) && hooks.some((hook) => isClaudeCodeSapilumeHookCommand(hook, expectation));
}

/** Remove only this installation's argv, retaining a user's shared matcher. */
export function withoutClaudeCodeSapilumeHookCommand(value: unknown, expectation: ClaudeCodeHookExpectation): unknown | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const entry = value as Record<string, unknown>;
  const hooks = entry['hooks'];
  if (!Array.isArray(hooks)) return value;
  const retained = hooks.filter((hook) => !isClaudeCodeSapilumeHookCommand(hook, expectation));
  if (retained.length === hooks.length) return value;
  if (retained.length === 0) return null;
  return { ...entry, hooks: retained };
}

function isExpectedClaudeCodeHook(value: unknown, expectation: ClaudeCodeHookExpectation, event: ClaudeCodeHookEvent): boolean {
  return canonicalJson(value) === canonicalJson(claudeCodeExpectedHook(expectation, event));
}

export function claudeCodeHookOwnership(hooks: unknown, expectation: ClaudeCodeHookExpectation): 'ABSENT' | 'EXACT' | 'PARTIAL_CONFLICT' {
  if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) return 'ABSENT';
  const eventStates = CLAUDE_CODE_HOOK_EVENTS.map((event) => {
    const entries = (hooks as Record<string, unknown>)[event];
    const ownedEntries = Array.isArray(entries) ? entries.filter((entry) => isClaudeCodeSapilumeHookEntry(entry, expectation)) : [];
    return {
      ownedEntryCount: ownedEntries.length,
      exact: ownedEntries.length === 1 && isExpectedClaudeCodeHook(ownedEntries[0], expectation, event),
    };
  });
  if (eventStates.every((event) => event.exact)) return 'EXACT';
  return eventStates.some((event) => event.ownedEntryCount > 0) ? 'PARTIAL_CONFLICT' : 'ABSENT';
}

export function claudeCodeHookDefinitionDigest(expectation: ClaudeCodeHookExpectation): string {
  return `sha256:${createHash('sha256')
    .update(
      canonicalJson({
        SessionStart: claudeCodeExpectedHook(expectation, 'SessionStart'),
        UserPromptSubmit: claudeCodeExpectedHook(expectation, 'UserPromptSubmit'),
        Stop: claudeCodeExpectedHook(expectation, 'Stop'),
        SessionEnd: claudeCodeExpectedHook(expectation, 'SessionEnd'),
      }),
      'utf8',
    )
    .digest('hex')}`;
}

export const CLAUDE_CODE_HOOK_EVENTS: readonly ClaudeCodeHookEvent[] = ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'];
