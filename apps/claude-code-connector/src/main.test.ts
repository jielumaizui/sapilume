import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('executes the compiled Claude CLI and preserves usage and fail-open hook responses', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-claude-cli-'));
  try {
    const run = (args: string[]) =>
      spawnSync(process.execPath, [fileURLToPath(new URL('../dist/main.js', import.meta.url)), ...args], {
        cwd: directory,
        env: { ...process.env, CLAUDE_CONFIG_DIR: directory, SAPILUME_DATA_DIR: directory },
        input: 'not valid json',
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      });
    const usage = run([]);
    expect(usage.error).toBeUndefined();
    expect(usage.status).toBe(1);
    expect(usage.stdout).toBe('');
    expect(usage.stderr).toContain('usage: sapilume-claude-code --hook');
    const hook = run(['--hook']);
    expect(hook.error).toBeUndefined();
    expect(hook.status).toBe(0);
    expect(JSON.parse(hook.stdout)).toEqual({});
    expect(hook.stderr).toContain('sapilume-claude-code hook:');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
