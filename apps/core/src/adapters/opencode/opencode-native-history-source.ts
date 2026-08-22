import { execFile } from 'node:child_process';
import { cliProcessInvocation } from '../agent-connector/cli-process-invocation.js';
import {
  openCodeTurnsFromExport,
  type OpenCodeHistorySession,
  type OpenCodeHistorySnapshot,
  type OpenCodeHistorySource,
} from './opencode-conversation-history-reader.js';

const MAX_CLI_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_SESSIONS = 20_000;
const MAX_NATIVE_SESSION_ID_BYTES = 1_024;
const CLI_TIMEOUT_MS = 30_000;

export interface OpenCodeCliRunner {
  run(input: { readonly executable: string; readonly args: readonly string[]; readonly signal: AbortSignal; readonly deadlineAtMs: number }): Promise<string>;
}

function assertLive(input: { readonly signal: AbortSignal; readonly deadlineAtMs: number }): void {
  if (input.signal.aborted) throw new Error('OPENCODE_HISTORY_CANCELLED');
  if (Date.now() >= input.deadlineAtMs) throw new Error('OPENCODE_HISTORY_DEADLINE');
}

function assertSessionId(nativeSessionId: string): void {
  if (nativeSessionId.length === 0 || nativeSessionId.startsWith('-') || Buffer.byteLength(nativeSessionId, 'utf8') > MAX_NATIVE_SESSION_ID_BYTES) {
    throw new Error('OPENCODE_HISTORY_SESSION_INVALID');
  }
}

const defaultRunner: OpenCodeCliRunner = {
  run(input) {
    assertLive(input);
    const timeoutMs = Math.min(CLI_TIMEOUT_MS, Math.max(1, input.deadlineAtMs - Date.now()));
    return new Promise((resolveRun, rejectRun) => {
      const invocation = cliProcessInvocation({ executable: input.executable, args: input.args, environment: process.env });
      execFile(
        invocation.executable,
        invocation.args,
        {
          timeout: timeoutMs,
          maxBuffer: MAX_CLI_OUTPUT_BYTES,
          windowsHide: true,
          signal: input.signal,
          env: invocation.env,
        },
        (error, stdout) => {
          if (error) {
            rejectRun(input.signal.aborted ? new Error('OPENCODE_HISTORY_CANCELLED') : error);
            return;
          }
          if (Buffer.byteLength(stdout, 'utf8') > MAX_CLI_OUTPUT_BYTES) {
            rejectRun(new Error('OPENCODE_HISTORY_OUTPUT_TOO_LARGE'));
            return;
          }
          resolveRun(stdout);
        },
      );
    });
  },
};

function parseJson(raw: string, failure: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(failure);
  }
}

/** Calls only OpenCode's documented CLI session list and export commands. */
export class OpenCodeNativeHistorySource implements OpenCodeHistorySource {
  constructor(
    private readonly options: {
      readonly executable?: string | undefined;
      readonly runner?: OpenCodeCliRunner | undefined;
    } = {},
  ) {}

  async listSessions(input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly OpenCodeHistorySession[]> {
    assertLive(input);
    const raw = await (this.options.runner ?? defaultRunner).run({
      executable: this.options.executable ?? 'opencode',
      args: ['session', 'list', '--format', 'json'],
      ...input,
    });
    assertLive(input);
    if (Buffer.byteLength(raw, 'utf8') > MAX_CLI_OUTPUT_BYTES) throw new Error('OPENCODE_HISTORY_OUTPUT_TOO_LARGE');
    const parsed = parseJson(raw, 'OPENCODE_SESSION_LIST_INVALID');
    if (!Array.isArray(parsed) || parsed.length > MAX_SESSIONS) throw new Error('OPENCODE_SESSION_LIST_INVALID');
    const ids = new Set<string>();
    const sessions = parsed.map((value): OpenCodeHistorySession => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('OPENCODE_SESSION_LIST_INVALID');
      const entry = value as Record<string, unknown>;
      const id = entry['id'];
      const updated = entry['updated'];
      if (typeof id !== 'string' || !Number.isSafeInteger(updated) || (updated as number) < 0 || ids.has(id)) {
        throw new Error('OPENCODE_SESSION_LIST_INVALID');
      }
      try {
        assertSessionId(id);
      } catch {
        throw new Error('OPENCODE_SESSION_LIST_INVALID');
      }
      ids.add(id);
      return { nativeSessionId: id, updatedAtMs: updated as number };
    });
    return sessions.sort(
      (left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0) || left.nativeSessionId.localeCompare(right.nativeSessionId, 'en'),
    );
  }

  async read(input: { nativeSessionId: string; signal: AbortSignal; deadlineAtMs: number }): Promise<OpenCodeHistorySnapshot> {
    assertLive(input);
    assertSessionId(input.nativeSessionId);
    const raw = await (this.options.runner ?? defaultRunner).run({
      executable: this.options.executable ?? 'opencode',
      args: ['export', input.nativeSessionId],
      ...input,
    });
    assertLive(input);
    if (Buffer.byteLength(raw, 'utf8') > MAX_CLI_OUTPUT_BYTES) throw new Error('OPENCODE_HISTORY_OUTPUT_TOO_LARGE');
    return {
      nativeSessionId: input.nativeSessionId,
      source: 'SESSION_EXPORT',
      turns: openCodeTurnsFromExport(input.nativeSessionId, parseJson(raw, 'OPENCODE_EXPORT_INVALID')),
    };
  }
}
