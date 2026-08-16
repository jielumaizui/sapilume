import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { z } from 'zod';
import {
  CodexThreadReadUnavailable,
  type CodexThreadReadClient,
} from './codex-native-history-source.js';
import { codexProcessInvocation } from './codex-cli-process.js';
import { terminateWindowsProcessTree } from './platform/windows-process-tree.js';

const JSONRPC_STDOUT_MAX_BYTES = 64 * 1024 * 1024;
const JSONRPC_STDERR_MAX_BYTES = 64 * 1024;
const CHILD_STDIN_CLOSE_GRACE_MS = 100;
const CHILD_TERMINATION_GRACE_MS = 100;
const CHILD_FORCE_EXIT_MAX_MS = 1_000;

const responseSchema = z.object({
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), message: z.string() }).passthrough().optional(),
}).passthrough();

interface PendingResponse {
  readonly resolve: (value: z.infer<typeof responseSchema>) => void;
  readonly reject: (error: Error) => void;
}

function writeMessage(child: ChildProcessWithoutNullStreams, message: unknown): void {
  child.stdin.write(`${JSON.stringify(message)}\n`, 'utf8');
}

function waitAtMost(completion: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    void completion.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function posixProcessGroupAlive(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

function signalPosixProcessGroup(processGroupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-processGroupId, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

async function waitForPosixProcessGroupExit(
  processGroupId: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadlineAtMs = Date.now() + timeoutMs;
  while (posixProcessGroupAlive(processGroupId)) {
    if (Date.now() >= deadlineAtMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return true;
}

async function terminateChild(
  child: ChildProcessWithoutNullStreams,
  closed: Promise<void>,
): Promise<void> {
  child.stdin.end();
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) {
      await closed;
      return;
    }
    if (await waitAtMost(closed, CHILD_STDIN_CLOSE_GRACE_MS)) return;
    if (child.pid === undefined) throw new Error('CODEX_APP_SERVER_CHILD_PID_MISSING');
    await terminateWindowsProcessTree(child.pid, false).catch(() => undefined);
    if (await waitAtMost(closed, CHILD_TERMINATION_GRACE_MS)) return;
    try {
      await terminateWindowsProcessTree(child.pid, true);
    } catch (error) {
      if (!(await waitAtMost(closed, CHILD_TERMINATION_GRACE_MS))) throw error;
      return;
    }
    if (!(await waitAtMost(closed, CHILD_FORCE_EXIT_MAX_MS))) {
      throw new Error('CODEX_APP_SERVER_CHILD_DID_NOT_EXIT');
    }
    return;
  }
  if (child.pid === undefined) throw new Error('CODEX_APP_SERVER_CHILD_PID_MISSING');
  await waitAtMost(closed, CHILD_STDIN_CLOSE_GRACE_MS);
  if (!posixProcessGroupAlive(child.pid)) return;
  signalPosixProcessGroup(child.pid, 'SIGTERM');
  if (await waitForPosixProcessGroupExit(child.pid, CHILD_TERMINATION_GRACE_MS)) return;
  signalPosixProcessGroup(child.pid, 'SIGKILL');
  if (!(await waitForPosixProcessGroupExit(child.pid, CHILD_FORCE_EXIT_MAX_MS))) {
    throw new Error('CODEX_APP_SERVER_PROCESS_GROUP_DID_NOT_EXIT');
  }
}

export class CodexAppServerThreadClient implements CodexThreadReadClient {
  constructor(
    private readonly options: {
      readonly executable?: string | undefined;
      readonly codexHome: string;
      readonly args?: readonly string[] | undefined;
    },
  ) {}

  async read(input: {
    nativeSessionId: string;
    signal: AbortSignal;
    deadlineAtMs: number;
  }): Promise<unknown> {
    return this.run(input, (request) => request(
      'thread/read',
      { threadId: input.nativeSessionId, includeTurns: true },
    ));
  }

  async list(input: {
    signal: AbortSignal;
    deadlineAtMs: number;
  }): Promise<readonly { archived: boolean; page: unknown }[]> {
    return this.run(input, async (request) => {
      const pages: Array<{ archived: boolean; page: unknown }> = [];
      for (const archived of [false, true]) {
        let cursor: string | null = null;
        do {
          const page = await request('thread/list', {
            cursor,
            limit: 100,
            archived,
            sourceKinds: ['cli'],
            useStateDbOnly: true,
          });
          pages.push({ archived, page });
          const nextCursor = z.object({ nextCursor: z.string().nullable() })
            .passthrough()
            .safeParse(page);
          if (!nextCursor.success) throw new Error('CODEX_THREAD_LIST_INVALID');
          cursor = nextCursor.data.nextCursor;
          if (pages.length > 100) throw new Error('CODEX_THREAD_LIST_PAGE_LIMIT');
        } while (cursor !== null);
      }
      return pages;
    });
  }

  private async run<T>(
    input: { signal: AbortSignal; deadlineAtMs: number },
    execute: (request: (method: string, params: unknown) => Promise<unknown>) => Promise<T>,
  ): Promise<T> {
    if (input.signal.aborted) throw new Error('CODEX_THREAD_READ_CANCELLED');
    const remaining = input.deadlineAtMs - Date.now();
    if (remaining <= 0) throw new Error('CODEX_THREAD_READ_DEADLINE');
    const invocation = codexProcessInvocation({
      executable: this.options.executable,
      args: this.options.args ?? ['app-server', '--stdio'],
      codexHome: this.options.codexHome,
    });
    const child = spawn(
      invocation.executable,
      invocation.args,
      {
        env: invocation.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      },
    );
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let buffer = '';
    let requestSettled = false;
    let requestError: unknown = null;
    const pending = new Map<string, PendingResponse>();
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

    const fail = (error: Error): void => {
      if (requestSettled) return;
      requestSettled = true;
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > JSONRPC_STDOUT_MAX_BYTES) {
        fail(new Error('CODEX_THREAD_READ_RESPONSE_TOO_LARGE'));
        return;
      }
      buffer += chunk.toString('utf8');
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim().length === 0) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          fail(new Error('CODEX_APP_SERVER_PROTOCOL_INVALID'));
          return;
        }
        const parsed = responseSchema.safeParse(raw);
        if (!parsed.success) continue;
        const waiter = pending.get(String(parsed.data.id));
        if (waiter !== undefined) {
          pending.delete(String(parsed.data.id));
          waiter.resolve(parsed.data);
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > JSONRPC_STDERR_MAX_BYTES) {
        fail(new Error('CODEX_APP_SERVER_STDERR_TOO_LARGE'));
      }
    });
    child.stdin.on('error', (error) => fail(new CodexThreadReadUnavailable(error.message)));
    child.once('error', (error) => fail(new CodexThreadReadUnavailable(error.message)));
    child.once('exit', (code, signal) => {
      if (!requestSettled) {
        fail(new CodexThreadReadUnavailable(`app-server exited: ${code ?? signal ?? 'unknown'}`));
      }
    });

    const waitFor = (id: number): Promise<z.infer<typeof responseSchema>> =>
      new Promise((resolve, reject) => pending.set(String(id), { resolve, reject }));
    const timer = setTimeout(() => fail(new Error('CODEX_THREAD_READ_DEADLINE')), remaining);
    const abort = (): void => fail(new Error('CODEX_THREAD_READ_CANCELLED'));
    input.signal.addEventListener('abort', abort, { once: true });
    try {
      const initialized = waitFor(1);
      writeMessage(child, {
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'sapilume-history', version: '1' },
          capabilities: { experimentalApi: false },
        },
      });
      const initializeResponse = await initialized;
      if (initializeResponse.error !== undefined) {
        throw new CodexThreadReadUnavailable(initializeResponse.error.message);
      }
      writeMessage(child, { method: 'initialized' });
      let nextRequestId = 2;
      const request = async (method: string, params: unknown): Promise<unknown> => {
        const id = nextRequestId;
        nextRequestId += 1;
        const pendingResponse = waitFor(id);
        writeMessage(child, { id, method, params });
        const response = await pendingResponse;
        if (response.error !== undefined || response.result === undefined) {
          throw new CodexThreadReadUnavailable(
            response.error?.message ?? `${method} returned no result`,
          );
        }
        return response.result;
      };
      const result = await execute(request);
      requestSettled = true;
      return result;
    } catch (error) {
      requestError = error;
      throw error;
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', abort);
      if (!requestSettled) fail(new Error('CODEX_APP_SERVER_REQUEST_ABORTED'));
      try {
        await terminateChild(child, closed);
      } catch (cleanupError) {
        if (requestError !== null) {
          throw new AggregateError(
            [requestError, cleanupError],
            'Codex app-server request and child cleanup both failed',
          );
        }
        throw cleanupError;
      }
    }
  }
}
