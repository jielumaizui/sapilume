import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const entry = vi.hoisted(() => ({ failure: undefined as unknown }));
vi.mock('./composition/root.js', () => ({
  startCore: async () => {
    throw entry.failure;
  },
}));
vi.mock('./platform/default-platform.js', () => ({ createDefaultPlatformAdapter: () => ({ kind: 'test' }) }));

const originalArgv = process.argv;
const originalExitCode = process.exitCode;
let sigint: ReturnType<typeof process.listeners>;
let sigterm: ReturnType<typeof process.listeners>;
beforeEach(() => {
  vi.resetModules();
  sigint = process.listeners('SIGINT');
  sigterm = process.listeners('SIGTERM');
  process.argv = [process.execPath, fileURLToPath(new URL('./main.ts', import.meta.url)), 'dev', 'serve', '--no-open', '--data-dir', '/absent-test-owner'];
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});
afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  for (const listener of process.listeners('SIGINT')) if (!sigint.includes(listener)) process.off('SIGINT', listener);
  for (const listener of process.listeners('SIGTERM')) if (!sigterm.includes(listener)) process.off('SIGTERM', listener);
  vi.restoreAllMocks();
});

describe('actual CLI invocation retirement handling', () => {
  it('waits for both the existing integrity reader and complete baseline retirement before releasing signal guards', async () => {
    const { DatabaseIntegrityChildUnreapedError } = await import('./adapters/sqlite/database-integrity.js');
    const { BaselineMaterializationRetirementPending } = await import('./composition/installation-lifecycle-baseline-preparation.js');
    const { ArtifactMaterializationRetirementPending } = await import('./composition/artifact-materialization-retirement.js');
    let closeReader!: () => void;
    let finishBaseline!: () => void;
    let finishArtifact!: () => void;
    const artifact = new ArtifactMaterializationRetirementPending(
      new Promise<void>((resolve) => {
        finishArtifact = resolve;
      }),
      new Error('artifact probe timed out'),
    );
    const reader = new DatabaseIntegrityChildUnreapedError(
      'isolated.db',
      123,
      new Promise((resolve) => {
        closeReader = resolve;
      }),
    );
    const baseline = new BaselineMaterializationRetirementPending(
      new Promise((resolve) => {
        finishBaseline = resolve;
      }),
      new Error('original failure'),
    );
    entry.failure = new AggregateError([reader, artifact, new AggregateError([baseline, baseline], 'duplicate reference')], 'resource retirement pending');
    await import('./main.js');
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(process.exit).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGINT')).toBe(sigint.length + 1);
    closeReader();
    await reader.settlement;
    await Promise.resolve();
    expect(process.listenerCount('SIGINT')).toBe(sigint.length + 1);
    process.emit('SIGINT');
    expect(process.exit).not.toHaveBeenCalled();
    finishBaseline();
    await baseline.retirement;
    await Promise.resolve();
    expect(process.listenerCount('SIGTERM')).toBe(sigterm.length + 1);
    finishArtifact();
    await vi.waitFor(() => expect(process.listenerCount('SIGINT')).toBe(sigint.length));
    expect(process.listenerCount('SIGTERM')).toBe(sigterm.length);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('reports deferred artifact cleanup failure after its reader closes without hard exit', async () => {
    const { ArtifactMaterializationRetirementPending } = await import('./composition/artifact-materialization-retirement.js');
    let fail!: (error: Error) => void;
    const artifact = new ArtifactMaterializationRetirementPending(
      new Promise<void>((_resolve, reject) => {
        fail = reject;
      }),
      new Error('probe timed out'),
    );
    entry.failure = artifact;
    await import('./main.js');
    await vi.waitFor(() => expect(process.listenerCount('SIGINT')).toBe(sigint.length + 1));
    const cleanup = new Error('artifact identity changed before deferred cleanup');
    fail(cleanup);
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(cleanup));
    expect(process.exitCode).toBe(1);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('reports artifact cleanup failure that settled before CLI entry observes it', async () => {
    const { ArtifactMaterializationRetirementPending } = await import('./composition/artifact-materialization-retirement.js');
    const cleanup = new Error('artifact cleanup failed before CLI observation');
    const artifact = new ArtifactMaterializationRetirementPending(Promise.reject(cleanup), new Error('probe timed out'));
    await expect(artifact.retirement).rejects.toBe(cleanup);
    entry.failure = new AggregateError([artifact], 'artifact preparation failed');
    await import('./main.js');
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(cleanup));
    expect(process.exitCode).toBe(1);
    expect(process.exit).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGINT')).toBe(sigint.length);
    expect(process.listenerCount('SIGTERM')).toBe(sigterm.length);
  });

  it('reports failed baseline retirement without converting it to an immediate hard exit', async () => {
    const { BaselineMaterializationRetirementPending } = await import('./composition/installation-lifecycle-baseline-preparation.js');
    let fail!: (error: Error) => void;
    const baseline = new BaselineMaterializationRetirementPending(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
      new Error('backup failed'),
    );
    entry.failure = baseline;
    await import('./main.js');
    await vi.waitFor(() => expect(process.listenerCount('SIGINT')).toBe(sigint.length + 1));
    const cleanup = new Error('source closed but intent CAS failed');
    fail(cleanup);
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(cleanup));
    expect(process.exitCode).toBe(1);
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('treats an incomplete bounded error census as unknown instead of authorizing hard exit', async () => {
    entry.failure = new AggregateError(
      Array.from({ length: 65 }, () => null),
      'bounded inspection',
    );
    await import('./main.js');
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith('BASELINE_RETIREMENT_ERROR_INSPECTION_INCOMPLETE'));
    expect(process.exit).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGINT')).toBe(sigint.length + 1);
  });

  it('preserves the original nonzero exit for an ordinary error with no retained resource', async () => {
    entry.failure = new Error('ordinary startup failure');
    await import('./main.js');
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledExactlyOnceWith(1));
    expect(process.listenerCount('SIGINT')).toBe(sigint.length);
  });
});
