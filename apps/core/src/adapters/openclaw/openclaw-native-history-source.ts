import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cliProcessInvocation } from '../agent-connector/cli-process-invocation.js';
import { CliProcessRunner } from '../agent-connector/cli-process-runner.js';
import {
  assertOpenClawHistoryLive,
  type OpenClawHistorySession,
  type OpenClawHistorySnapshot,
  type OpenClawHistorySource,
  openClawTurnsFromJsonl,
} from './openclaw-conversation-history-reader.js';
import { openClawHistoryProcessPolicy } from './openclaw-platform-composition.js';

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_SESSIONS = 20_000;
const CLI_TIMEOUT_MS = 30_000;
const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/u;

// The public SDK owns transcript storage and its cursor. Sapilume reads it in
// a bounded child process and never opens or guesses an OpenClaw store path.
const TRANSCRIPT_SCRIPT = [
  'const sdk = await import(process.argv[1]);',
  'const identity = JSON.parse(process.argv[2]);',
  'let cursor;',
  'let bytes = 0;',
  'let count = 0;',
  'for (;;) {',
  '  const input = { ...identity, maxEvents: 1000, maxBytes: 2 * 1024 * 1024 };',
  '  if (cursor !== undefined) input.cursor = cursor;',
  '  const page = await sdk.readSessionTranscriptRawDelta(input);',
  "  if (page.kind !== 'page' || !Array.isArray(page.events)) throw new Error('OPENCLAW_TRANSCRIPT_UNAVAILABLE');",
  '  for (const row of page.events) {',
  "    const line = JSON.stringify(row.event) + '\\n';",
  '    bytes += Buffer.byteLength(line);',
  "    if (++count > 40000 || bytes > 64 * 1024 * 1024) throw new Error('OPENCLAW_TRANSCRIPT_LIMIT');",
  '    process.stdout.write(line);',
  '  }',
  '  if (!page.hasMore) break;',
  "  if (typeof page.cursor !== 'string' || page.cursor === cursor || page.events.length === 0) throw new Error('OPENCLAW_TRANSCRIPT_CURSOR_INVALID');",
  '  cursor = page.cursor;',
  '}',
].join('\n');

interface ListedSession {
  readonly key: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly updatedAt: number;
}

interface ReadControl {
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number;
}

export interface OpenClawHistoryRunner {
  list(input: ReadControl & { readonly executable: string }): Promise<string>;
  transcript(input: ReadControl & { readonly executable: string; readonly session: ListedSession }): Promise<string>;
}

function sdkUrl(executable: string, environment: NodeJS.ProcessEnv): string {
  const candidates =
    isAbsolute(executable) || executable.includes('/') || executable.includes('\\')
      ? [resolve(executable)]
      : (environment['PATH'] ?? '')
          .split(delimiter)
          .filter(Boolean)
          .flatMap((directory) => {
            const base = join(directory, executable);
            return [base];
          });
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    try {
      const installedEntry = realpathSync(candidate);
      const sdk = createRequire(installedEntry).resolve('openclaw/plugin-sdk/session-transcript-runtime');
      let packageRoot = dirname(sdk);
      for (;;) {
        const parent = dirname(packageRoot);
        if (parent === packageRoot) throw new Error('OPENCLAW_TRANSCRIPT_SDK_UNAVAILABLE');
        try {
          const metadata = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { name?: unknown };
          if (metadata.name !== 'openclaw') throw new Error('OPENCLAW_TRANSCRIPT_SDK_UNAVAILABLE');
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        packageRoot = parent;
      }
      const withinPackage = relative(packageRoot, installedEntry);
      const matchesPackageEntry = withinPackage.length > 0 && !withinPackage.startsWith('..') && !isAbsolute(withinPackage);
      const matchesNpmShim =
        !matchesPackageEntry &&
        ['.cmd', '.ps1'].includes(extname(candidate).toLowerCase()) &&
        realpathSync(join(dirname(candidate), 'node_modules', 'openclaw')) === packageRoot;
      if (!matchesPackageEntry && !matchesNpmShim) throw new Error('OPENCLAW_TRANSCRIPT_SDK_UNAVAILABLE');
      return pathToFileURL(sdk).href;
    } catch {
      throw new Error('OPENCLAW_TRANSCRIPT_SDK_UNAVAILABLE');
    }
  }
  throw new Error('OPENCLAW_TRANSCRIPT_SDK_UNAVAILABLE');
}

export class ProcessOpenClawHistoryRunner implements OpenClawHistoryRunner {
  private readonly processPolicy: ReturnType<typeof openClawHistoryProcessPolicy>;

  constructor(
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly processes: Pick<CliProcessRunner, 'run'> = new CliProcessRunner(),
    platform?: NodeJS.Platform,
  ) {
    this.processPolicy = openClawHistoryProcessPolicy(platform);
  }

  private async run(input: ReadControl & { readonly executable: string; readonly args: readonly string[]; readonly maxBuffer: number }): Promise<string> {
    assertOpenClawHistoryLive(input);
    const result = await this.processes.run({
      invocation: cliProcessInvocation({
        executable: input.executable,
        args: input.args,
        environment: this.environment,
        platform: this.processPolicy.platform,
      }),
      timeoutMs: Math.min(CLI_TIMEOUT_MS, Math.max(1, input.deadlineAtMs - Date.now())),
      maxBuffer: input.maxBuffer,
      platform: this.processPolicy.platform,
      signal: input.signal,
    });
    assertOpenClawHistoryLive(input);
    if (result.error !== null) throw result.error;
    return result.stdout;
  }

  list(input: ReadControl & { readonly executable: string }): Promise<string> {
    return this.run({ ...input, args: ['sessions', '--json', '--all-agents', '--limit', 'all'], maxBuffer: MAX_OUTPUT_BYTES });
  }

  async transcript(input: ReadControl & { readonly executable: string; readonly session: ListedSession }): Promise<string> {
    let executable = input.executable;
    const resolutionInvocation = this.processPolicy.resolveExecutableInvocation?.(executable, this.environment);
    if (resolutionInvocation !== undefined) {
      assertOpenClawHistoryLive(input);
      const result = await this.processes.run({
        invocation: resolutionInvocation,
        timeoutMs: Math.min(CLI_TIMEOUT_MS, Math.max(1, input.deadlineAtMs - Date.now())),
        maxBuffer: 64 * 1024,
        signal: input.signal,
        platform: this.processPolicy.platform,
      });
      assertOpenClawHistoryLive(input);
      if (result.error !== null) throw result.error;
      const resolved: unknown = JSON.parse(result.stdout);
      if (typeof resolved !== 'string' || !isAbsolute(resolved)) throw new Error('OPENCLAW_TRANSCRIPT_SDK_UNAVAILABLE');
      executable = resolved;
    }
    return this.run({
      ...input,
      executable: process.execPath,
      args: [
        '--input-type=module',
        '-e',
        TRANSCRIPT_SCRIPT,
        sdkUrl(executable, this.environment),
        JSON.stringify({ agentId: input.session.agentId, sessionKey: input.session.key, sessionId: input.session.sessionId }),
      ],
      maxBuffer: MAX_OUTPUT_BYTES,
    });
  }
}

/** Reads OpenClaw's public session list and public raw transcript SDK. */
export class OpenClawNativeHistorySource implements OpenClawHistorySource {
  constructor(private readonly options: { readonly executable?: string; readonly runner?: OpenClawHistoryRunner } = {}) {}

  private async sessions(input: ReadControl): Promise<readonly ListedSession[]> {
    assertOpenClawHistoryLive(input);
    const raw = await (this.options.runner ?? new ProcessOpenClawHistoryRunner()).list({ executable: this.options.executable ?? 'openclaw', ...input });
    assertOpenClawHistoryLive(input);
    if (Buffer.byteLength(raw, 'utf8') > MAX_OUTPUT_BYTES) throw new Error('OPENCLAW_SESSION_LIST_TOO_LARGE');
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      throw new Error('OPENCLAW_SESSION_LIST_INVALID');
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('OPENCLAW_SESSION_LIST_INVALID');
    const rows = (value as Record<string, unknown>)['sessions'];
    if (!Array.isArray(rows) || rows.length > MAX_SESSIONS || (value as Record<string, unknown>)['hasMore'] !== false)
      throw new Error('OPENCLAW_SESSION_LIST_INVALID');
    const keys = new Set<string>();
    return rows.map((row): ListedSession => {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new Error('OPENCLAW_SESSION_LIST_INVALID');
      const entry = row as Record<string, unknown>;
      const { key, agentId, sessionId, updatedAt } = entry;
      if (
        typeof key !== 'string' ||
        key.length === 0 ||
        key.length > 4_096 ||
        keys.has(key) ||
        typeof agentId !== 'string' ||
        !SESSION_ID.test(agentId) ||
        typeof sessionId !== 'string' ||
        !SESSION_ID.test(sessionId) ||
        typeof updatedAt !== 'number' ||
        !Number.isSafeInteger(updatedAt) ||
        updatedAt < 0
      )
        throw new Error('OPENCLAW_SESSION_LIST_INVALID');
      keys.add(key);
      return { key, agentId, sessionId, updatedAt };
    });
  }

  async listSessions(input: ReadControl): Promise<readonly OpenClawHistorySession[]> {
    const sessions = await this.sessions(input);
    return sessions
      .map((session) => ({ nativeSessionId: session.key, transcriptSessionId: session.sessionId, updatedAtMs: session.updatedAt }))
      .sort((left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0) || left.nativeSessionId.localeCompare(right.nativeSessionId, 'en'));
  }

  async read(input: ReadControl & { readonly nativeSessionId: string }): Promise<OpenClawHistorySnapshot> {
    const session = (await this.sessions(input)).find((candidate) => candidate.key === input.nativeSessionId);
    if (session === undefined) throw new Error('OPENCLAW_HISTORY_SESSION_INVALID');
    const raw = await (this.options.runner ?? new ProcessOpenClawHistoryRunner()).transcript({
      executable: this.options.executable ?? 'openclaw',
      session,
      ...input,
    });
    assertOpenClawHistoryLive(input);
    if (Buffer.byteLength(raw, 'utf8') > MAX_OUTPUT_BYTES) throw new Error('OPENCLAW_TRANSCRIPT_LIMIT');
    return {
      nativeSessionId: session.key,
      source: 'PUBLIC_TRANSCRIPT_SDK',
      turns: openClawTurnsFromJsonl(session.sessionId, raw, input),
    };
  }
}
