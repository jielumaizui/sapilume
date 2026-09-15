import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as windowsProcessTree from '../../agent-connector/windows-process-tree.js';
import { WindowsCodexAppServerProcessLifecycle } from './windows-codex-app-server-process-lifecycle.js';

function controlledChild(input: { readonly exitCode?: number | null; readonly closeOnKill?: boolean } = {}): {
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed: Promise<void>;
  readonly close: () => void;
  readonly kill: ReturnType<typeof vi.fn>;
  readonly end: ReturnType<typeof vi.fn>;
} {
  let resolveClosed = (): void => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const end = vi.fn();
  const record = {
    pid: 42_001,
    exitCode: input.exitCode ?? null,
    signalCode: null as NodeJS.Signals | null,
    stdin: { end },
    kill: vi.fn(() => {
      if (input.closeOnKill !== false) {
        record.exitCode = 137;
        queueMicrotask(resolveClosed);
      }
      return true;
    }),
  };
  return { child: record as unknown as ChildProcessWithoutNullStreams, closed, close: resolveClosed, kill: record.kill, end };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Windows Codex app-server process lifecycle', () => {
  it('selects the bounded Windows session envelope', () => {
    expect(new WindowsCodexAppServerProcessLifecycle().sessionSettlement).toBe('bounded-windows');
  });

  it('bounds the exit-code-without-close branch instead of awaiting close forever', async () => {
    vi.useFakeTimers();
    vi.spyOn(windowsProcessTree, 'terminateWindowsProcessTree').mockResolvedValue(undefined);
    const fixture = controlledChild({ exitCode: 0, closeOnKill: false });
    const termination = new WindowsCodexAppServerProcessLifecycle().terminate(fixture.child, fixture.closed);
    const assertion = expect(termination).rejects.toThrow('CODEX_APP_SERVER_CHILD_DID_NOT_CLOSE');

    await vi.advanceTimersByTimeAsync(6_200);
    await assertion;
  });

  it('closes the direct child but fails closed when the tree owner fails', async () => {
    vi.useFakeTimers();
    const terminateTree = vi.spyOn(windowsProcessTree, 'terminateWindowsProcessTree').mockRejectedValue(new Error('synthetic tree failure'));
    const fixture = controlledChild();
    const termination = new WindowsCodexAppServerProcessLifecycle().terminate(fixture.child, fixture.closed);
    const assertion = expect(termination).rejects.toThrow('CODEX_APP_SERVER_PROCESS_TREE_TERMINATION_FAILED');

    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(terminateTree).toHaveBeenCalledOnce();
    expect(terminateTree).toHaveBeenCalledWith(42_001, true);
    expect(fixture.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('does not accept an already closed direct child when the tree owner cannot prove descendants', async () => {
    vi.useFakeTimers();
    vi.spyOn(windowsProcessTree, 'terminateWindowsProcessTree').mockRejectedValue(new Error('synthetic tree failure'));
    const fixture = controlledChild();
    fixture.close();
    const termination = new WindowsCodexAppServerProcessLifecycle().terminate(fixture.child, fixture.closed);
    const assertion = expect(termination).rejects.toThrow('CODEX_APP_SERVER_PROCESS_TREE_TERMINATION_FAILED');

    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(fixture.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('uses a direct-child fallback only after a successful tree owner does not deliver close', async () => {
    vi.useFakeTimers();
    vi.spyOn(windowsProcessTree, 'terminateWindowsProcessTree').mockResolvedValue(undefined);
    const fixture = controlledChild();
    const termination = new WindowsCodexAppServerProcessLifecycle().terminate(fixture.child, fixture.closed);

    await vi.advanceTimersByTimeAsync(5_100);
    await expect(termination).resolves.toBeUndefined();
    expect(fixture.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('never reports a successful tree settlement before the exact child close', async () => {
    vi.useFakeTimers();
    vi.spyOn(windowsProcessTree, 'terminateWindowsProcessTree').mockResolvedValue(undefined);
    const fixture = controlledChild({ closeOnKill: false });
    let settled = false;
    const termination = new WindowsCodexAppServerProcessLifecycle().terminate(fixture.child, fixture.closed).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(250);
    expect(settled).toBe(false);
    fixture.close();
    await termination;
    expect(settled).toBe(true);
  });

  it('keeps stdin open until the tree owner has taken responsibility for the live PID', async () => {
    let resolveTree = (): void => undefined;
    vi.spyOn(windowsProcessTree, 'terminateWindowsProcessTree').mockReturnValue(
      new Promise<void>((resolve) => {
        resolveTree = resolve;
      }),
    );
    const fixture = controlledChild({ closeOnKill: false });
    const termination = new WindowsCodexAppServerProcessLifecycle().terminate(fixture.child, fixture.closed);

    await new Promise((resolve) => setImmediate(resolve));
    expect(fixture.end).not.toHaveBeenCalled();
    fixture.close();
    resolveTree();
    await termination;
    expect(fixture.end).not.toHaveBeenCalled();
  });
});
