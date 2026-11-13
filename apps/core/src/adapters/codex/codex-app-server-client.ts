import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual, TextDecoder } from 'node:util';
import { z } from 'zod';
import type { CodexAppServerProcessLifecycle } from './codex-app-server-process-lifecycle.js';
import { codexProcessInvocation } from './codex-cli-process.js';
import { type CodexMarketplaceConfiguration, codexMarketplaceConfigurationSchema } from './codex-marketplace-configuration.js';
import { type CodexThreadReadClient, CodexThreadReadUnavailable } from './codex-native-history-source.js';
import { CODEX_MARKETPLACE_NAME, CODEX_PLUGIN_ID } from './codex-plugin-identity.js';

const JSONRPC_STDOUT_MAX_BYTES = 64 * 1024 * 1024;
const JSONRPC_STDERR_MAX_BYTES = 64 * 1024;
const SESSION_CLEANUP_FAILURE_MAX = 4;

function sameUserConfigFile(file: string, codexHome: string): boolean {
  if (!isAbsolute(file)) return false;
  const expected = join(codexHome, 'config.toml');
  if (resolve(file) === resolve(expected)) return true;
  try {
    return realpathSync.native(file) === realpathSync.native(expected);
  } catch {
    return false;
  }
}

function marketplaceUserLayer(raw: unknown, codexHome: string): { file: string; version: string; configuration: unknown } {
  const parsed = z
    .object({
      layers: z.array(
        z.object({
          name: z.object({ type: z.string(), file: z.string().optional(), profile: z.string().nullable().optional() }).passthrough(),
          version: z.string().min(1),
          config: z.unknown(),
          disabledReason: z.string().nullable().optional(),
        }),
      ),
    })
    .safeParse(raw);
  if (!parsed.success) throw new Error('CODEX_MARKETPLACE_CONFIG_READ_INVALID');
  const users = parsed.data.layers.filter((layer) => layer.name.type === 'user');
  const user = users[0];
  if (
    users.length !== 1 ||
    user === undefined ||
    user.name.profile != null ||
    user.disabledReason != null ||
    user.name.file === undefined ||
    !sameUserConfigFile(user.name.file, codexHome)
  )
    throw new Error('CODEX_MARKETPLACE_USER_LAYER_UNAVAILABLE');
  const document = z.record(z.string(), z.unknown()).safeParse(user.config);
  if (!document.success) throw new Error('CODEX_MARKETPLACE_CONFIG_READ_INVALID');
  let configuration: unknown = null;
  if (Object.hasOwn(document.data, 'marketplaces')) {
    const group = z.record(z.string(), z.unknown()).safeParse(document.data['marketplaces']);
    if (!group.success) throw new Error('CODEX_MARKETPLACE_CONFIG_READ_INVALID');
    if (Object.hasOwn(group.data, CODEX_MARKETPLACE_NAME)) configuration = group.data[CODEX_MARKETPLACE_NAME];
    if (configuration === null && Object.hasOwn(group.data, CODEX_MARKETPLACE_NAME)) throw new Error('CODEX_MARKETPLACE_CONFIG_READ_INVALID');
  }
  return { file: user.name.file, version: user.version, configuration };
}

const responseSchema = z
  .object({
    id: z.union([z.string(), z.number()]),
    result: z.unknown().optional(),
    error: z.object({ code: z.number().int(), message: z.string() }).passthrough().optional(),
  })
  .passthrough();

type JsonRpcResponse = z.infer<typeof responseSchema>;

interface PendingResponse {
  resolve(value: JsonRpcResponse): void;
  reject(error: Error): void;
}

interface JsonRpcSession {
  waitFor(id: number): Promise<JsonRpcResponse>;
  write(message: unknown): Promise<void> | undefined;
  assertAvailable(): void;
}

function createJsonRpcOutputReader(input: { readonly resolve: (response: JsonRpcResponse) => void; readonly fail: (error: Error) => void }): {
  readonly stdoutData: (chunk: Buffer) => void;
  readonly stderrData: (chunk: Buffer) => void;
  readonly stdoutEnd: () => void;
} {
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let buffer = '';
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  return {
    stdoutData: (chunk) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > JSONRPC_STDOUT_MAX_BYTES) {
        input.fail(new Error('CODEX_THREAD_READ_RESPONSE_TOO_LARGE'));
        return;
      }
      try {
        buffer += decoder.decode(chunk, { stream: true });
      } catch {
        input.fail(new Error('CODEX_APP_SERVER_PROTOCOL_INVALID'));
        return;
      }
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
          input.fail(new Error('CODEX_APP_SERVER_PROTOCOL_INVALID'));
          return;
        }
        const parsed = responseSchema.safeParse(raw);
        if (parsed.success) input.resolve(parsed.data);
      }
    },
    stderrData: (chunk) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > JSONRPC_STDERR_MAX_BYTES) input.fail(new Error('CODEX_APP_SERVER_STDERR_TOO_LARGE'));
    },
    stdoutEnd: () => {
      try {
        buffer += decoder.decode();
        if (buffer.trim().length > 0) input.fail(new Error('CODEX_APP_SERVER_PROTOCOL_INVALID'));
      } catch {
        input.fail(new Error('CODEX_APP_SERVER_PROTOCOL_INVALID'));
      }
    },
  };
}

function createSessionCleanupFailures(): { readonly failures: unknown[]; readonly record: (failure: unknown) => void } {
  const failures: unknown[] = [];
  const keys = new Set<string>();
  return {
    failures,
    record: (failure) => {
      const key =
        failure instanceof Error
          ? `${failure.name}\u0000${failure.message}\u0000${String((failure as NodeJS.ErrnoException).code ?? '')}`
          : `${typeof failure}\u0000${String(failure)}`;
      if (keys.has(key) || failures.length >= SESSION_CLEANUP_FAILURE_MAX) return;
      keys.add(key);
      failures.push(failure);
    },
  };
}

function writeBaselineMessage(child: ChildProcessWithoutNullStreams, message: unknown): void {
  child.stdin.write(`${JSON.stringify(message)}\n`, 'utf8');
}

function writeBoundedMessage(child: ChildProcessWithoutNullStreams, message: unknown, fail: (error: Error) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const rejectWrite = (error: unknown): void => {
      const failure = new CodexThreadReadUnavailable(error instanceof Error ? error.message : String(error));
      fail(failure);
      reject(failure);
    };
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`, 'utf8', (error) => {
        if (error === null || error === undefined) resolve();
        else rejectWrite(error);
      });
    } catch (error) {
      rejectWrite(error);
    }
  });
}

async function executeJsonRpcRequests<T>(
  session: JsonRpcSession,
  execute: (request: (method: string, params: unknown) => Promise<unknown>) => Promise<T>,
): Promise<T> {
  session.assertAvailable();
  const initialized = session.waitFor(1);
  const initializeWrite = session.write({
    id: 1,
    method: 'initialize',
    params: {
      clientInfo: { name: 'sapilume-history', version: '1' },
      capabilities: { experimentalApi: false },
    },
  });
  if (initializeWrite !== undefined) await initializeWrite;
  const initializeResponse = await initialized;
  if (initializeResponse.error !== undefined) {
    throw new CodexThreadReadUnavailable(initializeResponse.error.message);
  }
  session.assertAvailable();
  const initializedWrite = session.write({ method: 'initialized' });
  if (initializedWrite !== undefined) await initializedWrite;
  let nextRequestId = 2;
  const request = async (method: string, params: unknown): Promise<unknown> => {
    const id = nextRequestId;
    nextRequestId += 1;
    const pendingResponse = session.waitFor(id);
    const requestWrite = session.write({ id, method, params });
    if (requestWrite !== undefined) await requestWrite;
    const response = await pendingResponse;
    if (response.error !== undefined || response.result === undefined) {
      throw new CodexThreadReadUnavailable(response.error?.message ?? `${method} returned no result`);
    }
    return response.result;
  };
  return execute(request);
}

async function runBaselineSession<T>(input: {
  readonly child: ChildProcessWithoutNullStreams;
  readonly signal: AbortSignal;
  readonly remaining: number;
  readonly processLifecycle: CodexAppServerProcessLifecycle;
  readonly execute: (request: (method: string, params: unknown) => Promise<unknown>) => Promise<T>;
}): Promise<T> {
  const { child } = input;
  let closing = false;
  let stdoutEnded = false;
  let terminalError: Error | null = null;
  const cleanup = createSessionCleanupFailures();
  const pending = new Map<string, PendingResponse>();

  const fail = (error: Error): void => {
    if (closing) {
      cleanup.record(error);
      return;
    }
    terminalError ??= error;
    for (const waiter of pending.values()) waiter.reject(terminalError);
    pending.clear();
  };
  let resolveClosed = (): void => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const childClose = (): void => {
    resolveClosed();
    if (!closing) fail(new CodexThreadReadUnavailable('app-server closed'));
  };
  child.once('close', childClose);
  const reader = createJsonRpcOutputReader({
    fail,
    resolve: (response) => {
      if (terminalError !== null || closing) return;
      const waiter = pending.get(String(response.id));
      if (waiter !== undefined) {
        pending.delete(String(response.id));
        waiter.resolve(response);
      }
    },
  });
  const stdoutData = (chunk: Buffer): void => {
    if (!closing && !stdoutEnded && terminalError === null) reader.stdoutData(chunk);
  };
  const stderrData = (chunk: Buffer): void => {
    if (!closing && terminalError === null) reader.stderrData(chunk);
  };
  const stdoutEnd = (): void => {
    if (closing || stdoutEnded || terminalError !== null) return;
    stdoutEnded = true;
    reader.stdoutEnd();
  };
  const childError = (error: Error): void => fail(new CodexThreadReadUnavailable(error.message));
  const childExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (!closing) fail(new CodexThreadReadUnavailable(`app-server exited: ${code ?? signal ?? 'unknown'}`));
  };
  child.stdout.on('data', stdoutData);
  child.stdout.on('end', stdoutEnd);
  child.stderr.on('data', stderrData);
  child.stdin.on('error', childError);
  child.on('error', childError);
  child.on('exit', childExit);

  const assertAvailable = (): void => {
    if (terminalError !== null) throw terminalError;
    if (closing) throw new Error('CODEX_APP_SERVER_REQUEST_ABORTED');
    if (stdoutEnded) throw new CodexThreadReadUnavailable('app-server stdout ended');
  };
  const waitFor = (id: number): Promise<JsonRpcResponse> => {
    assertAvailable();
    const key = String(id);
    if (pending.has(key)) throw new Error('CODEX_APP_SERVER_REQUEST_ID_DUPLICATE');
    const response = new Promise<JsonRpcResponse>((resolve, reject) => pending.set(key, { resolve, reject }));
    // A synchronous write failure can reject this waiter before the request awaits it.
    void response.catch(() => undefined);
    return response;
  };
  const timer = setTimeout(() => fail(new Error('CODEX_THREAD_READ_DEADLINE')), input.remaining);
  const abort = (): void => fail(new Error('CODEX_THREAD_READ_CANCELLED'));
  input.signal.addEventListener('abort', abort, { once: true });
  if (input.signal.aborted) abort();
  let primaryFailed = false;
  let primaryError: unknown;
  let result: T | undefined;
  try {
    result = await executeJsonRpcRequests(
      {
        waitFor,
        write: (message) => {
          assertAvailable();
          writeBaselineMessage(child, message);
          return undefined;
        },
        assertAvailable,
      },
      input.execute,
    );
    if (terminalError !== null) throw terminalError;
  } catch (error) {
    primaryFailed = true;
    primaryError = terminalError ?? error;
  }
  if (pending.size > 0) fail(new Error('CODEX_APP_SERVER_REQUEST_ABORTED'));
  closing = true;
  clearTimeout(timer);
  input.signal.removeEventListener('abort', abort);
  try {
    await input.processLifecycle.terminate(child, closed);
  } catch (error) {
    cleanup.record(error);
  } finally {
    child.stdout.off('data', stdoutData);
    child.stdout.off('end', stdoutEnd);
    child.stderr.off('data', stderrData);
    child.stdin.off('error', childError);
    child.off('error', childError);
    child.off('exit', childExit);
    child.off('close', childClose);
  }
  if (cleanup.failures.length > 0) {
    const cleanupError =
      cleanup.failures.length === 1 ? cleanup.failures[0] : new AggregateError(cleanup.failures, 'Codex app-server child cleanup failed more than once');
    if (primaryFailed) {
      throw new AggregateError([primaryError, cleanupError], 'Codex app-server request and child cleanup both failed');
    }
    throw cleanupError;
  }
  if (primaryFailed) throw primaryError;
  return result as T;
}

async function runBoundedWindowsSession<T>(input: {
  readonly child: ChildProcessWithoutNullStreams;
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number;
  readonly processLifecycle: CodexAppServerProcessLifecycle;
  readonly execute: (request: (method: string, params: unknown) => Promise<unknown>) => Promise<T>;
}): Promise<T> {
  const { child } = input;
  let phase: 'running' | 'closing' = 'running';
  let stdoutEnded = false;
  let terminalError: Error | null = null;
  const pending = new Map<string, PendingResponse>();
  const { failures: cleanupFailures, record: recordCleanupFailure } = createSessionCleanupFailures();
  let resolveClosed = (): void => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let rejectTerminal = (_error: Error): void => undefined;
  const terminalFailure = new Promise<never>((_resolve, reject) => {
    rejectTerminal = reject;
  });
  void terminalFailure.catch(() => undefined);

  const enterTerminal = (error: Error): void => {
    if (terminalError === null) {
      terminalError = error;
      rejectTerminal(error);
    }
    for (const waiter of pending.values()) waiter.reject(terminalError);
    pending.clear();
  };
  const fail = (error: Error): void => {
    if (phase === 'closing') recordCleanupFailure(error);
    else enterTerminal(error);
  };
  const reader = createJsonRpcOutputReader({
    fail,
    resolve: (response) => {
      const waiter = pending.get(String(response.id));
      if (waiter !== undefined) {
        pending.delete(String(response.id));
        waiter.resolve(response);
      }
    },
  });
  const stdoutData = (chunk: Buffer): void => {
    if (phase === 'running' && !stdoutEnded && terminalError === null) reader.stdoutData(chunk);
  };
  const stdoutEnd = (): void => {
    if (phase !== 'running' || stdoutEnded || terminalError !== null) return;
    stdoutEnded = true;
    reader.stdoutEnd();
  };
  const stderrData = (chunk: Buffer): void => {
    if (phase === 'running' && terminalError === null) reader.stderrData(chunk);
  };
  const stdoutError = (error: Error): void => fail(new CodexThreadReadUnavailable(`app-server stdout failed: ${error.message}`));
  const stderrError = (error: Error): void => fail(new CodexThreadReadUnavailable(`app-server stderr failed: ${error.message}`));
  const stdinError = (error: Error): void => fail(new CodexThreadReadUnavailable(error.message));
  const childError = (error: Error): void => fail(new CodexThreadReadUnavailable(error.message));
  const childExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (phase === 'running') fail(new CodexThreadReadUnavailable(`app-server exited: ${code ?? signal ?? 'unknown'}`));
  };
  const childClose = (): void => {
    resolveClosed();
    if (phase === 'running') fail(new CodexThreadReadUnavailable('app-server closed'));
  };

  child.stdout.on('data', stdoutData);
  child.stdout.on('end', stdoutEnd);
  child.stdout.on('error', stdoutError);
  child.stderr.on('data', stderrData);
  child.stderr.on('error', stderrError);
  child.stdin.on('error', stdinError);
  child.on('error', childError);
  child.on('exit', childExit);
  child.once('close', childClose);

  const observe = <T>(completion: Promise<T>): Promise<T> => {
    void completion.catch(() => undefined);
    return completion;
  };
  const assertRunning = (): void => {
    if (terminalError !== null) throw terminalError;
    if (phase !== 'running') throw new Error('CODEX_APP_SERVER_REQUEST_ABORTED');
    if (stdoutEnded) throw new CodexThreadReadUnavailable('app-server stdout ended');
  };
  const waitFor = (id: number): Promise<JsonRpcResponse> => {
    assertRunning();
    const key = String(id);
    if (pending.has(key)) throw new Error('CODEX_APP_SERVER_REQUEST_ID_DUPLICATE');
    return observe(new Promise((resolve, reject) => pending.set(key, { resolve, reject })));
  };
  const abort = (): void => fail(new Error('CODEX_THREAD_READ_CANCELLED'));
  input.signal.addEventListener('abort', abort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  if (input.signal.aborted) abort();
  else {
    const remaining = input.deadlineAtMs - Date.now();
    if (remaining <= 0) fail(new Error('CODEX_THREAD_READ_DEADLINE'));
    else timer = setTimeout(() => fail(new Error('CODEX_THREAD_READ_DEADLINE')), remaining);
  }

  let primaryFailed = false;
  let primaryError: unknown;
  let result: T | undefined;
  try {
    const operation = executeJsonRpcRequests(
      {
        waitFor,
        write: (message) => writeBoundedMessage(child, message, fail),
        assertAvailable: assertRunning,
      },
      input.execute,
    );
    result = await Promise.race([operation, terminalFailure]);
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
  }
  phase = 'closing';
  if (!primaryFailed && terminalError !== null) {
    primaryFailed = true;
    primaryError = terminalError;
  }
  if (timer !== undefined) clearTimeout(timer);
  input.signal.removeEventListener('abort', abort);
  if (pending.size > 0) enterTerminal(terminalError ?? new Error('CODEX_APP_SERVER_REQUEST_ABORTED'));
  try {
    await input.processLifecycle.terminate(child, closed);
  } catch (error) {
    recordCleanupFailure(error);
  } finally {
    child.stdout.off('data', stdoutData);
    child.stdout.off('end', stdoutEnd);
    child.stdout.off('error', stdoutError);
    child.stderr.off('data', stderrData);
    child.stderr.off('error', stderrError);
    child.stdin.off('error', stdinError);
    child.off('error', childError);
    child.off('exit', childExit);
    child.off('close', childClose);
  }
  if (!primaryFailed && terminalError !== null && cleanupFailures.length === 0) recordCleanupFailure(terminalError);
  const cleanupFailed = cleanupFailures.length > 0;
  const cleanupError =
    cleanupFailures.length < 2 ? cleanupFailures[0] : new AggregateError(cleanupFailures, 'Codex app-server child cleanup failed more than once');
  if (primaryFailed && cleanupFailed) {
    throw new AggregateError([primaryError, cleanupError], 'Codex app-server request and child cleanup both failed');
  }
  if (primaryFailed) throw primaryError;
  if (cleanupFailed) throw cleanupError;
  return result as T;
}

export class CodexAppServerClient implements CodexThreadReadClient {
  constructor(
    private readonly options: {
      readonly executable?: string | undefined;
      readonly codexHome: string;
      readonly args?: readonly string[] | undefined;
      readonly processLifecycle: CodexAppServerProcessLifecycle;
    },
  ) {}

  async restorePluginConfiguration(input: { value: { readonly enabled?: boolean } | null; signal: AbortSignal; deadlineAtMs: number }): Promise<void> {
    const value = z.object({ enabled: z.boolean().optional() }).strict().nullable().parse(input.value);
    const result = await this.run(input, (request) =>
      request('config/value/write', {
        keyPath: `plugins.${JSON.stringify(CODEX_PLUGIN_ID)}`,
        value,
        mergeStrategy: 'replace',
      }),
    );
    z.object({ status: z.enum(['ok', 'okOverridden']), version: z.string(), filePath: z.string() })
      .passthrough()
      .parse(result);
  }

  async restoreMarketplaceConfiguration(input: { value: CodexMarketplaceConfiguration; signal: AbortSignal; deadlineAtMs: number }): Promise<void> {
    const value = codexMarketplaceConfigurationSchema.extend({ source: z.string() }).parse(input.value);
    await this.run(input, async (request) => {
      const read = async () => marketplaceUserLayer(await request('config/read', { includeLayers: true }), this.options.codexHome);
      const before = await read();
      input.signal.throwIfAborted();
      if (Date.now() >= input.deadlineAtMs) throw new Error('CODEX_MARKETPLACE_RESTORE_DEADLINE');
      if (isDeepStrictEqual(before.configuration, value)) return;
      if (before.configuration !== null) throw new Error('CODEX_MARKETPLACE_CONFIGURATION_CONFLICT');
      const result = await request('config/value/write', {
        keyPath: `marketplaces.${JSON.stringify(CODEX_MARKETPLACE_NAME)}`,
        value,
        mergeStrategy: 'replace',
        filePath: before.file,
        expectedVersion: before.version,
      });
      const written = z.object({ status: z.enum(['ok', 'okOverridden']), version: z.string().min(1), filePath: z.string() }).safeParse(result);
      if (!written.success || !sameUserConfigFile(written.data.filePath, this.options.codexHome)) throw new Error('CODEX_MARKETPLACE_CONFIG_WRITE_INVALID');
      if (!isDeepStrictEqual((await read()).configuration, value)) throw new Error('CODEX_MARKETPLACE_CONFIGURATION_NOT_RESTORED');
    });
  }

  async read(input: { nativeSessionId: string; signal: AbortSignal; deadlineAtMs: number }): Promise<unknown> {
    return this.run(input, (request) => request('thread/read', { threadId: input.nativeSessionId, includeTurns: true }));
  }

  async list(input: { signal: AbortSignal; deadlineAtMs: number }): Promise<readonly { archived: boolean; page: unknown }[]> {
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
          const nextCursor = z.object({ nextCursor: z.string().nullable() }).passthrough().safeParse(page);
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
    const child = spawn(invocation.executable, invocation.args, {
      env: invocation.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: this.options.processLifecycle.detached,
    });
    if (this.options.processLifecycle.sessionSettlement === 'baseline-posix') {
      return runBaselineSession({ child, signal: input.signal, remaining, processLifecycle: this.options.processLifecycle, execute });
    }
    return runBoundedWindowsSession({
      child,
      signal: input.signal,
      deadlineAtMs: input.deadlineAtMs,
      processLifecycle: this.options.processLifecycle,
      execute,
    });
  }
}
