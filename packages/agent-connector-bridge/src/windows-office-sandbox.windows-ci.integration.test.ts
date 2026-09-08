import { type ChildProcess, execFileSync, fork, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  isWindowsOfficeSandboxCleanupFailure,
  secureNativeFiles,
  WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED,
  type WindowsOfficeSandboxProcessPin,
} from './secure-native-files.js';

const nativeWindowsCi = process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1';
const launcherPath = fileURLToPath(new URL('../build/Release/windows_office_sandbox_launcher.exe', import.meta.url));
const NATIVE_CHILD_DEADLINE_MS = 10_000;
const FORCED_CLOSE_DEADLINE_MS = 2_000;

interface HarnessChild<T extends ChildProcess = ChildProcess> {
  readonly child: T;
  readonly label: string;
  readonly closed: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  readonly launcherOwnership: LauncherOwnership | undefined;
  probe: () => void;
  failure: Error | undefined;
  nativeExitCode: number | undefined;
  nativePin: WindowsOfficeSandboxProcessPin | undefined;
  settled: boolean;
}

interface LauncherOwnership {
  readonly expectedParentPid: number;
  readonly profileName: string;
}

function streamSettled(stream: NodeJS.ReadableStream | NodeJS.WritableStream): boolean {
  const state = stream as {
    readonly destroyed?: boolean | undefined;
    readonly readableEnded?: boolean | undefined;
    readonly writableFinished?: boolean | undefined;
  };
  return state.destroyed === true || state.readableEnded === true || state.writableFinished === true;
}

function ownHarnessChild<T extends ChildProcess>(child: T, label: string, launcherOwnership?: LauncherOwnership): HarnessChild<T> {
  let resolveClosed!: (result: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void;
  const streams = child.stdio.filter((stream): stream is NonNullable<(typeof child.stdio)[number]> => stream !== null);
  const owned: HarnessChild<T> = {
    child,
    label,
    closed: new Promise((resolve) => {
      resolveClosed = resolve;
    }),
    launcherOwnership,
    nativeExitCode: undefined,
    nativePin: undefined,
    probe: () => undefined,
    failure: undefined,
    settled: false,
  };
  const error = (failure: Error): void => {
    owned.failure ??= failure;
  };
  const finish = (): void => {
    if (owned.settled) return;
    owned.settled = true;
    child.off('close', close);
    child.off('disconnect', probe);
    child.off('error', error);
    child.off('exit', probe);
    for (const stream of streams) {
      stream.off('close', probe);
      stream.off('end', probe);
      stream.off('error', error);
      stream.off('finish', probe);
    }
    resolveClosed({ code: owned.nativeExitCode ?? child.exitCode, signal: child.signalCode });
  };
  const probe = (): void => {
    if (owned.settled || owned.nativePin === undefined) return;
    try {
      const nativeExitCode = secureNativeFiles.settleWindowsOfficeSandboxProcess(owned.nativePin.handle, 0);
      if (nativeExitCode !== null) owned.nativeExitCode = nativeExitCode;
    } catch (failure) {
      error(failure instanceof Error ? failure : new Error(String(failure)));
    }
    if (owned.nativeExitCode !== undefined && !child.connected && streams.every(streamSettled)) finish();
  };
  const close = (): void => {
    if (launcherOwnership === undefined) finish();
    else probe();
  };
  owned.probe = probe;
  child.on('error', error);
  child.on('close', close);
  child.on('disconnect', probe);
  child.on('exit', probe);
  for (const stream of streams) {
    stream.on('close', probe);
    stream.on('end', probe);
    stream.on('error', error);
    stream.on('finish', probe);
  }
  if (launcherOwnership !== undefined) {
    try {
      if (child.pid === undefined) throw new Error(`${label} pid is unavailable before native pinning`);
      owned.nativePin = secureNativeFiles.pinWindowsOfficeSandboxProcess(child.pid, launcherOwnership.expectedParentPid, launcherPath);
      probe();
    } catch (failure) {
      error(failure instanceof Error ? failure : new Error(String(failure)));
    }
  }
  return owned;
}

async function withDeadline<T>(operation: Promise<T>, timeoutMs: number, message: string | (() => string)): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(typeof message === 'string' ? message : message())), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function forceCloseHarnessChild(owned: HarnessChild, primary?: unknown): Promise<void> {
  const failures: unknown[] = primary === undefined ? [] : [primary];
  if (!owned.settled) {
    if (owned.nativePin !== undefined && owned.launcherOwnership !== undefined) {
      try {
        secureNativeFiles.terminateWindowsOfficeSandboxProcess(owned.nativePin.handle, owned.launcherOwnership.profileName);
        owned.probe();
      } catch (error) {
        failures.push(error);
      }
    }
    if (owned.child.connected) {
      try {
        owned.child.disconnect();
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      owned.child.kill('SIGKILL');
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await waitForOwnedSettlement(owned, FORCED_CLOSE_DEADLINE_MS, 'after forced termination');
  } catch (error) {
    failures.push(error);
  }
  if (owned.failure !== undefined && !failures.includes(owned.failure)) failures.push(owned.failure);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${owned.label} and exact-close cleanup both failed`);
}

async function waitForOwnedSettlement(
  owned: HarnessChild,
  timeoutMs: number,
  phase = '',
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  let poll: NodeJS.Timeout | undefined;
  try {
    if (owned.nativePin !== undefined) {
      poll = setInterval(owned.probe, 25);
      owned.probe();
    }
    return await withDeadline(
      owned.closed,
      timeoutMs,
      () =>
        `${owned.label} did not reach exact close${phase.length === 0 ? '' : ` ${phase}`} (exit=${owned.child.exitCode ?? 'null'}, signal=${
          owned.child.signalCode ?? 'null'
        }, connected=${String(owned.child.connected)}, nativePin=${String(owned.nativePin !== undefined)})`,
    );
  } finally {
    if (poll !== undefined) clearInterval(poll);
  }
}

async function waitForHarnessClose(owned: HarnessChild, timeoutMs: number): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  try {
    const result = await waitForOwnedSettlement(owned, timeoutMs);
    if (owned.failure !== undefined) throw owned.failure;
    return result;
  } catch (error) {
    await forceCloseHarnessChild(owned, error);
    throw error;
  }
}

async function terminateHarnessChild(owned: HarnessChild, graceMs = 5_000): Promise<void> {
  if (owned.settled) return;
  if (owned.nativePin !== undefined && owned.launcherOwnership !== undefined) {
    try {
      secureNativeFiles.terminateWindowsOfficeSandboxProcess(owned.nativePin.handle, owned.launcherOwnership.profileName);
      owned.probe();
      await waitForOwnedSettlement(owned, graceMs);
      if (owned.failure !== undefined) throw owned.failure;
      return;
    } catch (error) {
      await forceCloseHarnessChild(owned, error);
      return;
    }
  }
  try {
    owned.child.kill('SIGTERM');
  } catch (error) {
    await forceCloseHarnessChild(owned, error);
    return;
  }
  try {
    await waitForOwnedSettlement(owned, graceMs, 'after graceful termination');
    if (owned.failure !== undefined) throw owned.failure;
  } catch (error) {
    await forceCloseHarnessChild(owned, error);
  }
}

async function waitForHarnessMessage<T>(owned: HarnessChild, timeoutMs: number, parse: (message: unknown) => T): Promise<T> {
  try {
    return await new Promise<T>((resolve, reject) => {
      let finished = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        owned.child.off('message', message);
        owned.child.off('error', error);
        owned.child.off('close', close);
        for (const stream of owned.child.stdio) stream?.off('error', error);
      };
      const finish = (failure?: unknown, value?: T): void => {
        if (finished) return;
        finished = true;
        cleanup();
        if (failure === undefined) resolve(value as T);
        else reject(failure);
      };
      const message = (value: unknown): void => {
        try {
          finish(undefined, parse(value));
        } catch (parseFailure) {
          finish(parseFailure);
        }
      };
      const error = (failure: Error): void => finish(failure);
      const close = (code: number | null, signal: NodeJS.Signals | null): void =>
        finish(new Error(`${owned.label} closed before publishing its message (${code ?? signal ?? 'unknown'})`));
      const timer = setTimeout(() => finish(new Error(`${owned.label} message deadline expired`)), timeoutMs);
      owned.child.once('message', message);
      owned.child.once('error', error);
      owned.child.once('close', close);
      for (const stream of owned.child.stdio) stream?.once('error', error);
    });
  } catch (primary) {
    await forceCloseHarnessChild(owned, primary);
    throw primary;
  }
}

function workerPidFrom(message: unknown, label: string): number {
  const pid = (message as { pid?: unknown }).pid;
  if (!Number.isSafeInteger(pid) || (pid as number) < 1) throw new Error(`${label} process identity is invalid`);
  return pid as number;
}

function parentDeathPidsFrom(message: unknown): { readonly launcherPid: number; readonly workerPid: number } {
  const record = message as { launcherPid?: unknown; workerPid?: unknown };
  if (
    !Number.isSafeInteger(record.launcherPid) ||
    (record.launcherPid as number) < 1 ||
    !Number.isSafeInteger(record.workerPid) ||
    (record.workerPid as number) < 1
  ) {
    throw new Error('parent-death process graph identity is invalid');
  }
  return { launcherPid: record.launcherPid as number, workerPid: record.workerPid as number };
}

function profileName(): string {
  return `Sapilume.OfficeParser.${randomBytes(8).toString('hex')}.${randomBytes(6).toString('hex')}.1`;
}

function setAccessOracleDacl(path: string, packageSid: string): void {
  const userSid = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
    { encoding: 'utf8', timeout: NATIVE_CHILD_DEADLINE_MS, windowsHide: true },
  ).trim();
  execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `*${userSid}:(RX)`, `*${packageSid}:(RX)`], {
    stdio: 'ignore',
    timeout: NATIVE_CHILD_DEADLINE_MS,
    windowsHide: true,
  });
}

async function probeLpacPackageAccess(profile: string, workspace: string, allPackages: string, restrictedPackages: string): Promise<unknown> {
  const probe = join(workspace, 'lpac-access-probe.mjs');
  const nodePath = join(workspace, 'node.exe');
  copyFileSync(process.execPath, nodePath);
  writeFileSync(
    probe,
    `import { readFileSync } from 'node:fs';
const readable = (path) => { try { readFileSync(path); return true; } catch { return false; } };
process.send({ allPackages: readable(process.argv[2]), restrictedPackages: readable(process.argv[3]) }, () => process.disconnect());
`,
    { flag: 'wx' },
  );
  const owned = ownHarnessChild(
    fork(probe, [allPackages, restrictedPackages], {
      execPath: launcherPath,
      execArgv: [profile, workspace, nodePath, '--preserve-symlinks', '--preserve-symlinks-main'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    }),
    'LPAC access oracle',
    { expectedParentPid: process.pid, profileName: profile },
  );
  let stderr = '';
  const stderrData = (chunk: Buffer): void => {
    if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8').slice(0, 64 * 1024 - stderr.length);
  };
  owned.child.stderr!.on('data', stderrData);
  try {
    const response = await waitForHarnessMessage(owned, NATIVE_CHILD_DEADLINE_MS, (message) => message);
    const closed = await waitForHarnessClose(owned, NATIVE_CHILD_DEADLINE_MS);
    if (closed.code !== 0) throw new Error(`LPAC access oracle failed (${closed.code ?? closed.signal ?? 'unknown'}): ${stderr}`);
    return response;
  } finally {
    owned.child.stderr!.off('data', stderrData);
    await terminateHarnessChild(owned);
  }
}

async function holdProfileStorage(profile: string): Promise<HarnessChild<ReturnType<typeof spawn>>> {
  const script = `
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SapilumeProfileHandle {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr handle);
}
'@
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$profileKey = "Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\$sid"
$profileRoot = (Get-ItemProperty -LiteralPath $profileKey).ProfileImagePath
$profilePath = [IO.Path]::Combine($profileRoot, 'AppData', 'Local', 'Packages', $env:SAPILUME_TEST_PROFILE_NAME.ToLowerInvariant(), 'AC', 'delete-adverse.lock')
$parent = [IO.Path]::GetDirectoryName($profilePath)
$deadline = [DateTime]::UtcNow.AddSeconds(4)
while (-not [IO.Directory]::Exists($parent)) {
  if ([DateTime]::UtcNow -ge $deadline) { throw 'AppContainer profile storage was not materialized' }
  Start-Sleep -Milliseconds 25
}
$handle = [SapilumeProfileHandle]::CreateFile($profilePath, [uint32]3221225472, 3, [IntPtr]::Zero, 2, 0, [IntPtr]::Zero)
if ($handle -eq [IntPtr](-1)) { throw "CreateFile failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
[Console]::Out.WriteLine('LOCKED')
[Console]::Out.Flush()
Start-Sleep -Seconds 10
[void][SapilumeProfileHandle]::CloseHandle($handle)
`;
  const owned = ownHarnessChild(
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, SAPILUME_TEST_PROFILE_NAME: profile },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }),
    'profile storage holder',
  );
  try {
    await new Promise<void>((resolve, reject) => {
      let finished = false;
      let stdout = '';
      let stderr = '';
      const cleanup = (): void => {
        clearTimeout(timeout);
        owned.child.stdout!.off('data', stdoutData);
        owned.child.stdout!.off('error', error);
        owned.child.stderr!.off('data', stderrData);
        owned.child.stderr!.off('error', error);
        owned.child.off('error', error);
        owned.child.off('close', close);
      };
      const finish = (failure?: unknown): void => {
        if (finished) return;
        finished = true;
        cleanup();
        if (failure === undefined) resolve();
        else reject(failure);
      };
      const stdoutData = (chunk: Buffer): void => {
        stdout += chunk.toString('utf8');
        if (stdout.includes('LOCKED')) finish();
      };
      const stderrData = (chunk: Buffer): void => {
        if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8').slice(0, 64 * 1024 - stderr.length);
      };
      const error = (failure: Error): void => finish(failure);
      const close = (code: number | null, signal: NodeJS.Signals | null): void =>
        finish(new Error(`profile storage holder closed before readiness (${code ?? signal ?? 'unknown'}): ${stderr}`));
      const timeout = setTimeout(() => finish(new Error(`profile storage holder readiness timed out: ${stderr}`)), 5_000);
      owned.child.stdout!.on('data', stdoutData);
      owned.child.stdout!.once('error', error);
      owned.child.stderr!.on('data', stderrData);
      owned.child.stderr!.once('error', error);
      owned.child.once('error', error);
      owned.child.once('close', close);
    });
  } catch (primary) {
    await forceCloseHarnessChild(owned, primary);
    throw primary;
  }
  return owned;
}

function removeOwnerRoot(path: string): void {
  rmSync(path, { force: true, recursive: true, maxRetries: 100, retryDelay: 50 });
}

async function deleteProfileEventually(profile: string, workspace: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      secureNativeFiles.deleteWindowsOfficeSandboxProfile(profile, workspace);
      return;
    } catch (error) {
      if (!isWindowsOfficeSandboxCleanupFailure(error) || attempt === 39) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function waitForExit(child: HarnessChild, timeoutMs: number): Promise<number | null> {
  return (await waitForHarnessClose(child, timeoutMs)).code;
}

async function waitForProcessAbsent(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`sandbox worker ${pid} survived its owner process`);
}

interface HarnessPinnedLauncher {
  readonly label: string;
  readonly pin: WindowsOfficeSandboxProcessPin;
  readonly profileName: string;
  settled: boolean;
}

function ownPinnedLauncher(pid: number, parentPid: number, profileName: string, label: string): HarnessPinnedLauncher {
  return {
    label,
    pin: secureNativeFiles.pinWindowsOfficeSandboxProcess(pid, parentPid, launcherPath),
    profileName,
    settled: false,
  };
}

async function waitForPinnedLauncher(owned: HarnessPinnedLauncher, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!owned.settled) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`${owned.label} did not reach native process-handle settlement`);
    owned.settled = secureNativeFiles.settleWindowsOfficeSandboxProcess(owned.pin.handle, Math.min(25, remaining)) !== null;
    if (!owned.settled) await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function terminatePinnedLauncher(owned: HarnessPinnedLauncher): Promise<void> {
  if (owned.settled) return;
  secureNativeFiles.terminateWindowsOfficeSandboxProcess(owned.pin.handle, owned.profileName);
  owned.settled = secureNativeFiles.settleWindowsOfficeSandboxProcess(owned.pin.handle, 0) !== null;
  if (!owned.settled) throw new Error(`${owned.label} native termination returned before process-handle settlement`);
}

interface NativeOfficeFixture {
  readonly label: string;
  readonly ownerRoot: string;
  readonly profile: string;
  readonly workspace: string;
  readonly afterCleanup?: readonly (() => void | Promise<void>)[] | undefined;
  readonly beforeProfileDelete?: readonly (() => void | Promise<void>)[] | undefined;
  child?: HarnessChild | undefined;
  launcher?: HarnessPinnedLauncher | undefined;
  profileCreated: boolean;
  workerPid?: number | undefined;
}

async function finishNativeOfficeFixture(fixture: NativeOfficeFixture, primary?: unknown): Promise<void> {
  const failures: unknown[] = primary === undefined ? [] : [primary];
  const attempt = async (cleanup: () => void | Promise<void>): Promise<void> => {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  };
  if (fixture.child !== undefined) {
    await attempt(() => terminateHarnessChild(fixture.child!));
  }
  if (fixture.launcher !== undefined) {
    await attempt(async () => {
      try {
        await waitForPinnedLauncher(fixture.launcher!, FORCED_CLOSE_DEADLINE_MS);
      } catch {
        await terminatePinnedLauncher(fixture.launcher!);
      }
    });
  }
  if (fixture.child !== undefined && !fixture.child.settled) {
    await attempt(() => waitForHarnessClose(fixture.child!, FORCED_CLOSE_DEADLINE_MS).then(() => undefined));
  }
  const processesSettled = (fixture.child === undefined || fixture.child.settled) && (fixture.launcher === undefined || fixture.launcher.settled);
  let profileClean = !fixture.profileCreated;
  if (processesSettled && fixture.profileCreated) {
    for (const cleanup of fixture.beforeProfileDelete ?? []) await attempt(cleanup);
    await attempt(async () => {
      await deleteProfileEventually(fixture.profile, fixture.workspace);
      profileClean = true;
    });
  } else if (!processesSettled) {
    failures.push(new Error(`${fixture.label} process graph remains unsettled`));
  }
  if (profileClean) {
    await attempt(() => removeOwnerRoot(fixture.ownerRoot));
  }
  for (const cleanup of fixture.afterCleanup ?? []) await attempt(cleanup);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${fixture.label} and ordered exact cleanup failed`);
}

async function runNativeOfficeFixture<T>(fixture: NativeOfficeFixture, body: () => Promise<T>): Promise<T> {
  let primary: unknown;
  let result!: T;
  try {
    result = await body();
  } catch (error) {
    primary = error;
  }
  await finishNativeOfficeFixture(fixture, primary);
  return result;
}

describe.skipIf(!nativeWindowsCi)('Windows Office sandbox native workspace', () => {
  it('returns the canonical workspace and rejects a foreign ACE without repairing it', async () => {
    const name = profileName();
    const ownerRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-workspace-'));
    const workspace = join(ownerRoot, 'workspace');
    let foreignAce = false;
    const fixture: NativeOfficeFixture = {
      label: 'DACL adverse probe',
      ownerRoot,
      profile: name,
      profileCreated: false,
      workspace,
      beforeProfileDelete: [
        () => {
          if (!foreignAce) return;
          execFileSync('icacls', [workspace, '/remove:g', '*S-1-1-0'], {
            stdio: 'ignore',
            timeout: NATIVE_CHILD_DEADLINE_MS,
            windowsHide: true,
          });
          foreignAce = false;
        },
      ],
    };
    await runNativeOfficeFixture(fixture, async () => {
      expect(secureNativeFiles.createWindowsOfficeSandboxProfile(name, workspace)).toBe(workspace);
      fixture.profileCreated = true;
      expect(secureNativeFiles.assertWindowsOfficeSandboxWorkspace(name, workspace)).toBe(workspace);

      foreignAce = true;
      execFileSync('icacls', [workspace, '/grant', '*S-1-1-0:(R)'], {
        stdio: 'ignore',
        timeout: NATIVE_CHILD_DEADLINE_MS,
        windowsHide: true,
      });
      expect(() => secureNativeFiles.assertWindowsOfficeSandboxWorkspace(name, workspace)).toThrow(/exact protected DACL/u);
    });
  });

  it('proves that LPAC denies All Application Packages and allows restricted packages', async () => {
    const name = profileName();
    const ownerRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-workspace-'));
    const workspace = join(ownerRoot, 'workspace');
    const fixture: NativeOfficeFixture = { label: 'LPAC access probe', ownerRoot, profile: name, profileCreated: false, workspace };
    await runNativeOfficeFixture(fixture, async () => {
      secureNativeFiles.createWindowsOfficeSandboxProfile(name, workspace);
      fixture.profileCreated = true;
      const allPackages = join(workspace, 'all-packages');
      const restrictedPackages = join(workspace, 'restricted-packages');
      mkdirSync(allPackages);
      mkdirSync(restrictedPackages);
      const allPackagesMarker = join(allPackages, 'marker');
      const restrictedPackagesMarker = join(restrictedPackages, 'marker');
      writeFileSync(allPackagesMarker, 'aap');
      writeFileSync(restrictedPackagesMarker, 'arap');
      setAccessOracleDacl(allPackagesMarker, 'S-1-15-2-1');
      setAccessOracleDacl(restrictedPackagesMarker, 'S-1-15-2-2');
      await expect(probeLpacPackageAccess(name, workspace, allPackagesMarker, restrictedPackagesMarker)).resolves.toEqual({
        allPackages: false,
        restrictedPackages: true,
      });
    });
  });

  it('releases the worker when the IPC owner disconnects', async () => {
    const name = profileName();
    const ownerRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-workspace-'));
    const workspace = join(ownerRoot, 'workspace');
    const fixture: NativeOfficeFixture = { label: 'IPC-owner sandbox', ownerRoot, profile: name, profileCreated: false, workspace };
    await runNativeOfficeFixture(fixture, async () => {
      secureNativeFiles.createWindowsOfficeSandboxProfile(name, workspace);
      fixture.profileCreated = true;
      const nodePath = join(workspace, 'node.exe');
      const probe = join(workspace, 'ipc-owner-probe.mjs');
      copyFileSync(process.execPath, nodePath);
      writeFileSync(probe, "process.send?.({ pid: process.pid }); process.once('disconnect', () => process.exit(0));\n", { flag: 'wx' });
      fixture.child = ownHarnessChild(
        fork(probe, [], {
          execPath: launcherPath,
          execArgv: [name, workspace, nodePath, '--preserve-symlinks', '--preserve-symlinks-main'],
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        }),
        'IPC-owner sandbox launcher',
        { expectedParentPid: process.pid, profileName: name },
      );
      fixture.workerPid = await waitForHarnessMessage(fixture.child, 5_000, (message) => workerPidFrom(message, 'sandbox worker'));
      fixture.child.child.disconnect();
      await expect(waitForExit(fixture.child, 5_000)).resolves.toBe(0);
    });
  });

  it('terminates only the exact launcher identity and exact AppContainer child', async () => {
    const name = profileName();
    const ownerRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-workspace-'));
    const workspace = join(ownerRoot, 'workspace');
    const fixture: NativeOfficeFixture = { label: 'exact-termination sandbox', ownerRoot, profile: name, profileCreated: false, workspace };
    await runNativeOfficeFixture(fixture, async () => {
      secureNativeFiles.createWindowsOfficeSandboxProfile(name, workspace);
      fixture.profileCreated = true;
      const nodePath = join(workspace, 'node.exe');
      const probe = join(workspace, 'exact-termination-probe.mjs');
      copyFileSync(process.execPath, nodePath);
      writeFileSync(probe, 'process.send?.({ pid: process.pid }); setInterval(() => {}, 1000);\n', { flag: 'wx' });
      const launch = (label: string): HarnessChild =>
        ownHarnessChild(
          fork(probe, [], {
            execPath: launcherPath,
            execArgv: [name, workspace, nodePath, '--preserve-symlinks', '--preserve-symlinks-main'],
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          }),
          label,
          { expectedParentPid: process.pid, profileName: name },
        );
      const preReady = launch('pre-ready exact-termination sandbox launcher');
      await terminateHarnessChild(preReady);
      expect(preReady.settled).toBe(true);

      fixture.child = launch('exact-termination sandbox launcher');
      fixture.workerPid = await waitForHarnessMessage(fixture.child, 5_000, (message) => workerPidFrom(message, 'exact-termination worker'));
      expect(fixture.child.nativePin?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
      expect(() => secureNativeFiles.pinWindowsOfficeSandboxProcess(fixture.child!.child.pid!, process.pid + 1, launcherPath)).toThrow(
        /parent identity changed/u,
      );
      expect(() => secureNativeFiles.pinWindowsOfficeSandboxProcess(fixture.child!.child.pid!, process.pid, `${launcherPath}.foreign`)).toThrow(
        /executable changed/u,
      );
      expect(() => process.kill(fixture.workerPid!, 0)).not.toThrow();
      expect(() => secureNativeFiles.terminateWindowsOfficeSandboxProcess(fixture.child!.nativePin!.handle, profileName())).toThrow(
        /another AppContainer profile/u,
      );
      expect(() => process.kill(fixture.workerPid!, 0)).not.toThrow();

      secureNativeFiles.terminateWindowsOfficeSandboxProcess(fixture.child.nativePin!.handle, name);
      fixture.child.probe();
      await expect(waitForExit(fixture.child, 5_000)).resolves.not.toBeNull();
      await expect(waitForProcessAbsent(fixture.workerPid, 5_000)).resolves.toBeUndefined();
    });
  });

  it('kills an unresponsive worker job when its Core-side parent dies', async () => {
    const name = profileName();
    const ownerRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-workspace-'));
    const workspace = join(ownerRoot, 'workspace');
    const fixture: NativeOfficeFixture = { label: 'parent-death sandbox', ownerRoot, profile: name, profileCreated: false, workspace };
    await runNativeOfficeFixture(fixture, async () => {
      secureNativeFiles.createWindowsOfficeSandboxProfile(name, workspace);
      fixture.profileCreated = true;
      const nodePath = join(workspace, 'node.exe');
      const probe = join(workspace, 'parent-death-probe.mjs');
      const controllerEntry = join(ownerRoot, 'parent-death-controller.mjs');
      copyFileSync(process.execPath, nodePath);
      writeFileSync(probe, 'process.send?.({ pid: process.pid }, () => { for (;;) {} });\n', { flag: 'wx' });
      writeFileSync(
        controllerEntry,
        `import { fork } from 'node:child_process';
const [launcher, profile, workspace, nodePath, probe] = process.argv.slice(2);
const worker = fork(probe, [], {
  execPath: launcher,
  execArgv: [profile, workspace, nodePath, '--preserve-symlinks', '--preserve-symlinks-main'],
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
});
worker.once('message', (message) => process.send?.(
  { launcherPid: worker.pid, workerPid: message.pid },
  () => process.once('message', (command) => { if (command === 'RELEASE_PARENT') process.exit(0); }),
));
`,
        { flag: 'wx' },
      );
      fixture.child = ownHarnessChild(
        fork(controllerEntry, [launcherPath, name, workspace, nodePath, probe], {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        }),
        'parent-death controller',
      );
      const graph = await waitForHarnessMessage(fixture.child, 5_000, parentDeathPidsFrom);
      fixture.workerPid = graph.workerPid;
      fixture.launcher = ownPinnedLauncher(graph.launcherPid, fixture.child.child.pid!, name, 'parent-death sandbox launcher');
      fixture.child.child.send('RELEASE_PARENT');
      await expect(waitForExit(fixture.child, 5_000)).resolves.toBe(0);
      await expect(waitForPinnedLauncher(fixture.launcher, 5_000)).resolves.toBeUndefined();
      await expect(waitForProcessAbsent(fixture.workerPid, 5_000)).resolves.toBeUndefined();
    });
  });

  it('rejects a junction substituted for the workspace', async () => {
    const name = profileName();
    const foreign = mkdtempSync(join(tmpdir(), 'sapilume-office-sandbox-foreign-'));
    const ownerRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-workspace-'));
    const workspace = join(ownerRoot, 'workspace');
    const ownedWorkspace = join(ownerRoot, 'owned-workspace');
    let junctionCreated = false;
    let workspaceMoved = false;
    const fixture: NativeOfficeFixture = {
      label: 'junction adverse probe',
      ownerRoot,
      profile: name,
      profileCreated: false,
      workspace,
      beforeProfileDelete: [
        () => {
          if (!junctionCreated) return;
          unlinkSync(workspace);
          junctionCreated = false;
        },
        () => {
          if (!workspaceMoved) return;
          renameSync(ownedWorkspace, workspace);
          workspaceMoved = false;
        },
      ],
      afterCleanup: [() => rmSync(foreign, { force: true, recursive: true })],
    };
    await runNativeOfficeFixture(fixture, async () => {
      secureNativeFiles.createWindowsOfficeSandboxProfile(name, workspace);
      fixture.profileCreated = true;
      renameSync(workspace, ownedWorkspace);
      workspaceMoved = true;
      symlinkSync(foreign, workspace, 'junction');
      junctionCreated = true;
      expect(() => secureNativeFiles.assertWindowsOfficeSandboxWorkspace(name, workspace)).toThrow(/WINDOWS_OFFICE_SANDBOX_INVALID/u);
    });
  });

  it('deletes the exact profile after its owned workspace parent is already absent', async () => {
    const name = profileName();
    const firstRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-workspace-'));
    const firstWorkspace = join(firstRoot, 'workspace');
    const first: NativeOfficeFixture = {
      label: 'missing workspace parent cleanup',
      ownerRoot: firstRoot,
      profile: name,
      profileCreated: false,
      workspace: firstWorkspace,
      afterCleanup: [
        async () => {
          mkdirSync(firstRoot, { recursive: true });
          await deleteProfileEventually(name, firstWorkspace);
          removeOwnerRoot(firstRoot);
        },
      ],
    };
    await runNativeOfficeFixture(first, async () => {
      secureNativeFiles.createWindowsOfficeSandboxProfile(name, firstWorkspace);
      first.profileCreated = true;
      removeOwnerRoot(firstRoot);
    });

    const replacementRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-workspace-'));
    const replacementWorkspace = join(replacementRoot, 'workspace');
    const replacement: NativeOfficeFixture = {
      label: 'same-name profile recreation proof',
      ownerRoot: replacementRoot,
      profile: name,
      profileCreated: false,
      workspace: replacementWorkspace,
    };
    await runNativeOfficeFixture(replacement, async () => {
      expect(secureNativeFiles.createWindowsOfficeSandboxProfile(name, replacementWorkspace)).toBe(replacementWorkspace);
      replacement.profileCreated = true;
    });
  });

  it('checks the real DeleteAppContainerProfile failure while profile storage is open', async () => {
    const name = profileName();
    const ownerRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-workspace-'));
    const workspace = join(ownerRoot, 'workspace');
    const fixture: NativeOfficeFixture = { label: 'profile-storage holder', ownerRoot, profile: name, profileCreated: false, workspace };
    await runNativeOfficeFixture(fixture, async () => {
      secureNativeFiles.createWindowsOfficeSandboxProfile(name, workspace);
      fixture.profileCreated = true;
      const marker = join(workspace, 'profile-storage-marker');
      writeFileSync(marker, 'materialize');
      await probeLpacPackageAccess(name, workspace, marker, marker);
      fixture.child = await holdProfileStorage(name);
      expect(() => secureNativeFiles.deleteWindowsOfficeSandboxProfile(name, workspace)).toThrow(
        expect.objectContaining({ code: WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED, message: expect.stringMatching(/HRESULT/u) }),
      );
    });
  });
});
