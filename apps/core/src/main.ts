#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './adapters/sqlite/database.js';
import { config } from './config.js';
import { InstallationStore } from './composition/installation.js';
import { startCore } from './composition/root.js';
import { MacosPlatformAdapter } from './platform/macos-platform.js';

interface CliFlags {
  dataDir?: string | undefined;
  port?: number | undefined;
  noOpen: boolean;
}

function parseFlags(args: string[]): CliFlags {
  const flags: CliFlags = { noOpen: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--data-dir') {
      flags.dataDir = args[index + 1];
      index += 1;
    } else if (arg === '--port') {
      const value = Number(args[index + 1]);
      if (!Number.isInteger(value) || value <= 0 || value > 65535) {
        throw new Error(`invalid --port value: ${args[index + 1] ?? ''}`);
      }
      flags.port = value;
      index += 1;
    } else if (arg === '--no-open') {
      flags.noOpen = true;
    }
  }
  return flags;
}

function usage(): string {
  return [
    'Usage:',
    '  sapilume serve [--data-dir DIR] [--port N] [--no-open]',
    '  sapilume open  [--data-dir DIR]',
  ].join('\n');
}

async function commandServe(flags: CliFlags): Promise<void> {
  const core = await startCore({
    dataDir: flags.dataDir,
    port: flags.port,
    autoOpen: !flags.noOpen,
  });
  console.log(`Sapilume Control Center: ${core.url}`);
  const shutdown = () => {
    void core.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function commandOpen(flags: CliFlags): Promise<void> {
  const platform = new MacosPlatformAdapter();
  const dataDir = flags.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? platform.defaultDataDir();
  const dbFile = join(dataDir, 'sapilume.db');
  if (!existsSync(dbFile)) {
    console.error('SAPILUME_CORE_NOT_RUNNING: no local installation found; start it with `sapilume serve`.');
    process.exit(1);
  }
  const db = openDatabase(dbFile, config.sqliteBusyTimeoutMs.value);
  try {
    const installation = new InstallationStore(db).get();
    if (!installation) {
      console.error('SAPILUME_CORE_NOT_RUNNING: installation record missing; start it with `sapilume serve`.');
      process.exit(1);
      return;
    }
    const url = `http://127.0.0.1:${installation.controlCenterPort}/`;
    const response = await fetch(`${url}health/live`, { signal: AbortSignal.timeout(2000) }).catch(
      () => null,
    );
    if (!response || !response.ok) {
      console.error(
        `SAPILUME_CORE_NOT_RUNNING: core is not answering on ${url}; start it with \`sapilume serve\`.`,
      );
      process.exit(1);
      return;
    }
    // Opening the canonical URL re-establishes the browser session even when
    // the previous cookie was lost; the bookmark itself never carries one.
    await platform.openBrowser(url);
    console.log(`Opened ${url}`);
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] !== undefined && !args[0].startsWith('-') ? args[0] : 'serve';
  const flags = parseFlags(command === 'serve' && args[0] !== 'serve' ? args : args.slice(1));
  if (command === 'serve') {
    await commandServe(flags);
  } else if (command === 'open') {
    await commandOpen(flags);
  } else {
    console.error(usage());
    process.exit(1);
  }
}

/**
 * Entry-point detection that survives bin symlinks: when invoked as
 * `node_modules/.bin/sapilume`, process.argv[1] is the symlink while
 * import.meta.url resolves to the real file (Node does not preserve
 * symlinks by default).
 */
export function isInvokedAsScript(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) {
    return false;
  }
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isInvokedAsScript(import.meta.url, process.argv[1])) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
