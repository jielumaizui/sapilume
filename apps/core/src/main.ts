#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  ControlCenterRuntimeFiles,
  type ControlCenterRuntimeDescriptor,
} from './composition/control-center-runtime.js';
import { startCore, type StartCoreOptions } from './composition/root.js';
import { MacosPlatformAdapter } from './platform/macos-platform.js';
import type { PlatformAdapter } from './platform/platform-adapter.js';

export interface CliFlags {
  dataDir?: string | undefined;
  port?: number | undefined;
  noOpen: boolean;
}

export interface CliInvocation {
  command: 'serve' | 'open';
  flags: CliFlags;
}

function requiredValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.length === 0 || value.startsWith('-')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseFlags(args: string[], command: CliInvocation['command']): CliFlags {
  const flags: CliFlags = { noOpen: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--data-dir') {
      flags.dataDir = requiredValue(args, index, '--data-dir');
      index += 1;
    } else if (arg === '--port') {
      if (command !== 'serve') {
        throw new Error('--port is only valid with serve');
      }
      const rawValue = requiredValue(args, index, '--port');
      const value = Number(rawValue);
      if (!Number.isInteger(value) || value <= 0 || value > 65535) {
        throw new Error(`invalid --port value: ${rawValue}`);
      }
      flags.port = value;
      index += 1;
    } else if (arg === '--no-open') {
      if (command !== 'serve') {
        throw new Error('--no-open is only valid with serve');
      }
      flags.noOpen = true;
    } else {
      throw new Error(`unknown argument: ${arg ?? ''}`);
    }
  }
  return flags;
}

export function parseCliArguments(args: string[]): CliInvocation {
  const first = args[0];
  let command: CliInvocation['command'];
  if (first === undefined || first.startsWith('-')) {
    command = 'serve';
  } else if (first === 'serve' || first === 'open') {
    command = first;
  } else {
    throw new Error(`unknown command: ${first}`);
  }
  const flagArgs = first === 'serve' || first === 'open' ? args.slice(1) : args;
  return { command, flags: parseFlags(flagArgs, command) };
}

export function toStartCoreOptions(flags: CliFlags): StartCoreOptions {
  const options: StartCoreOptions = {};
  if (flags.dataDir !== undefined) {
    options.dataDir = flags.dataDir;
  }
  if (flags.port !== undefined) {
    options.port = flags.port;
  }
  if (flags.noOpen) {
    options.autoOpen = false;
  }
  return options;
}

function usage(): string {
  return [
    'Usage:',
    '  sapilume serve [--data-dir DIR] [--port N] [--no-open]',
    '  sapilume open  [--data-dir DIR]',
  ].join('\n');
}

async function commandServe(flags: CliFlags): Promise<void> {
  const core = await startCore(toStartCoreOptions(flags));
  console.log(`Sapilume Control Center: ${core.url}`);
  const shutdown = () => {
    void core.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function commandOpen(flags: CliFlags): Promise<void> {
  const platform = new MacosPlatformAdapter();
  const opened = await openControlCenter(flags, platform);
  console.log(`Opened ${opened.canonicalUrl}`);
}

export interface OpenedControlCenter {
  canonicalUrl: string;
  openUrl: string;
}

function requestBrowserOpenUrl(
  runtime: ControlCenterRuntimeDescriptor,
  bootstrapCredential: string,
): Promise<string> {
  const canonical = new URL(runtime.canonicalUrl);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: '127.0.0.1',
        port: runtime.port,
        path: '/api/v1/session/open-ticket',
        method: 'POST',
        headers: {
          host: canonical.host,
          'x-sapilume-bootstrap': bootstrapCredential,
          'content-length': '0',
        },
        timeout: 2_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`WEB_SESSION_BOOTSTRAP_FAILED: ${response.statusCode ?? 0}`));
            return;
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              openUrl?: unknown;
            };
            if (typeof body.openUrl !== 'string') {
              throw new Error('missing openUrl');
            }
            const openUrl = new URL(body.openUrl);
            if (
              openUrl.origin !== canonical.origin ||
              !openUrl.hash.startsWith('#sapilume-bootstrap=')
            ) {
              throw new Error('invalid openUrl');
            }
            resolve(openUrl.href);
          } catch {
            reject(new Error('WEB_SESSION_BOOTSTRAP_RESPONSE_INVALID'));
          }
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('CORE_OPEN_TIMEOUT')));
    request.on('error', reject);
    request.end();
  });
}

/** Opens the running core without opening SQLite in this launcher process. */
export async function openControlCenter(
  flags: Pick<CliFlags, 'dataDir'>,
  platform: PlatformAdapter,
): Promise<OpenedControlCenter> {
  const dataDir = flags.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? platform.defaultDataDir();
  const runtimeFiles = new ControlCenterRuntimeFiles(dataDir);
  const runtime = runtimeFiles.read();
  const bootstrapCredential = runtimeFiles.readBootstrapCredential();
  if (!runtime || !bootstrapCredential) {
    throw new Error(
      'SAPILUME_CORE_NOT_RUNNING: no active local core found; start it with `sapilume serve`.',
    );
  }
  const openUrl = await requestBrowserOpenUrl(runtime, bootstrapCredential).catch(() => {
    throw new Error(
      `SAPILUME_CORE_NOT_RUNNING: core is not answering on ${runtime.canonicalUrl}; start it with \`sapilume serve\`.`,
    );
  });
  await platform.openBrowser(openUrl);
  return { canonicalUrl: runtime.canonicalUrl, openUrl };
}

async function main(): Promise<void> {
  const { command, flags } = parseCliArguments(process.argv.slice(2));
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
