#!/usr/bin/env node
import { runClaudeCodeHookMain } from './hook-main.js';

async function main(): Promise<void> {
  if (process.argv[2] !== '--hook') {
    process.stderr.write('usage: sapilume-claude-code --hook\n');
    process.exit(1);
  }
  await runClaudeCodeHookMain();
}

main().catch((error: unknown) => {
  process.stderr.write(`sapilume-claude-code: ${error instanceof Error ? error.message : String(error)}\n`);
  process.stdout.write('{}\n');
});
