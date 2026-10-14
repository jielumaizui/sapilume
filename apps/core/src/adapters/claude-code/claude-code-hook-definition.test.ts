import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeCodeExpectedHook, isClaudeCodeSapilumeHookEntry, withoutClaudeCodeSapilumeHookCommand } from './claude-code-hook-definition.js';

describe('Claude native argv hook', () => {
  it('executes literal paths with spaces, quotes and shell metacharacters without a shell', () => {
    const root = mkdtempSync(join(tmpdir(), "sapilume $ ' hooks "));
    try {
      const nodePath = process.platform === 'win32' ? process.execPath : join(root, 'node $bin');
      if (process.platform !== 'win32') symlinkSync(process.execPath, nodePath);
      const bridgeMainPath = join(root, "bridge ' $content.cjs");
      writeFileSync(bridgeMainPath, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
      const definition = claudeCodeExpectedHook({ nodePath, bridgeMainPath }, 'Stop') as { hooks: Array<{ command: string; args: string[] }> };
      const hook = definition.hooks[0]!;
      expect(execFileSync(hook.command, hook.args, { encoding: 'utf8' })).toBe('["--hook"]');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('owns exact bridge argv, retires the previous shell entry and retains other hooks using the same Node', () => {
    const expectation = { nodePath: '/bin/node', bridgeMainPath: '/sapilume/bridge.js' };
    const foreign = { type: 'command', command: expectation.nodePath, args: ['/user/hook.js', '--hook'] };
    const owned = (claudeCodeExpectedHook(expectation, 'Stop') as { hooks: unknown[] }).hooks[0];
    const retired = { type: 'command', command: '"/bin/node" "/sapilume/bridge.js" --hook' };
    expect(isClaudeCodeSapilumeHookEntry({ hooks: [foreign] }, expectation)).toBe(false);
    expect(withoutClaudeCodeSapilumeHookCommand({ matcher: 'shared', hooks: [owned, foreign, retired] }, expectation)).toEqual({
      matcher: 'shared',
      hooks: [foreign],
    });
  });
});
