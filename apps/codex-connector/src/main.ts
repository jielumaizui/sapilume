#!/usr/bin/env node
import { runHookMain } from './hook-main.js';
import { runMcpMain } from './mcp-main.js';

/**
 * `sapilume-codex --hook`: short-lived, stateless Codex Hook bridge.
 * `sapilume-codex --mcp`: stdio MCP bridge for connector status and explicit cognition commands.
 * Neither opens SQLite, holds business state or writes diagnostics to stdout.
 */
async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode === '--hook') {
    await runHookMain();
    return;
  }
  if (mode === '--mcp') {
    await runMcpMain();
    return;
  }
  process.stderr.write('usage: sapilume-codex (--hook | --mcp)\n');
  process.exit(1);
}

main().catch((error: unknown) => {
  // Fail-open for the Hook path: Codex must keep working even when the
  // bridge is broken. Diagnostics go to stderr only, and the Hook response
  // contract still gets its empty object.
  process.stderr.write(`sapilume-codex: ${error instanceof Error ? error.message : String(error)}\n`);
  if (process.argv[2] === '--mcp') {
    process.exit(1);
  }
  process.stdout.write('{}\n');
});
