import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isWindowsOfficeSandboxRollbackFailure,
  secureNativeFiles,
  WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED,
} from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultWindowsOfficeSandboxLauncherPath } from '../../composition/paths.js';
import { OfficeParseWorkerPool } from './office-worker-pool.js';
import { officeWorkerLaunch } from './office-worker-sandbox.js';
import { SourceFileImportInvalid, SourceFileImportUnsupported, SourceFileParserUnavailable, SourceFileParseTimeout } from './source-evidence-values.js';
import { type ExactChildSettlement, type OwnedOfficeChild, terminateOwnedOfficeChild } from './windows-office-worker-child.js';
import { OFFICE_WORKER_RETIREMENT_FAILED, OfficeWorkerRetirementFailure, WindowsOfficeParseWorkerPool } from './windows-office-worker-pool.js';
import { windowsOfficeWorkerLaunch } from './windows-office-worker-sandbox.js';
import { OFFICE_CANONICAL_MAX_BYTES, OFFICE_LOCATOR_MAX_BYTES } from './worker/office-worker-protocol.js';

const workerEntryPath = fileURLToPath(new URL('../../../test-fixtures/office-worker-fixture.mjs', import.meta.url));
type TestPool = OfficeParseWorkerPool | WindowsOfficeParseWorkerPool;
const pools: TestPool[] = [];
const directories: string[] = [];
const windowsSandbox = {
  launcherPath: defaultWindowsOfficeSandboxLauncherPath,
  createProfile: (profileName: string, workspacePath: string) => secureNativeFiles.createWindowsOfficeSandboxProfile(profileName, workspacePath),
  assertWorkspace: (profileName: string, workspacePath: string) => secureNativeFiles.assertWindowsOfficeSandboxWorkspace(profileName, workspacePath),
  pinLauncher: (pid: number) => secureNativeFiles.pinWindowsOfficeSandboxProcess(pid, process.pid, defaultWindowsOfficeSandboxLauncherPath),
  settleLauncher: (handle: object, timeoutMs: number) => secureNativeFiles.settleWindowsOfficeSandboxProcess(handle, timeoutMs) !== null,
  terminateLauncher: (handle: object, profileName: string) => secureNativeFiles.terminateWindowsOfficeSandboxProcess(handle, profileName),
  deleteProfile: (profileName: string, workspacePath: string) => secureNativeFiles.deleteWindowsOfficeSandboxProfile(profileName, workspacePath),
};

async function cleanupTestResources(testPools: Array<Pick<TestPool, 'close'>>, testDirectories: string[]): Promise<void> {
  const failures = (await Promise.allSettled(testPools.splice(0).map((pool) => pool.close())))
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => result.reason);
  while (testDirectories.length > 0) {
    try {
      rmSync(testDirectories.pop()!, {
        recursive: true,
        force: true,
        maxRetries: process.platform === 'win32' ? 5 : 0,
        retryDelay: 100,
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Office worker test resource cleanup failed');
}

afterEach(() => cleanupTestResources(pools, directories));

function createPool(options: { deadlineMs?: number } = {}): { pool: TestPool; tempDir: string } {
  const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-pool-'));
  directories.push(tempDir);
  const common = { tempDir, workerEntryPath, defaultSize: 1, maxSize: 1, ...options };
  const pool = process.platform === 'win32' ? new WindowsOfficeParseWorkerPool({ ...common, sandbox: windowsSandbox }) : new OfficeParseWorkerPool(common);
  pools.push(pool);
  return { pool, tempDir };
}

function staged(pool: TestPool, tempDir: string): string[] {
  const root = process.platform === 'win32' ? dirname(pool.stagingDir()) : tempDir;
  return readdirSync(root, { recursive: true })
    .map(String)
    .filter((name) => /(?:^|\/)(?:in|out|loc)-/.test(name));
}

describe('Office parse worker pool', () => {
  it('binds the Windows capability policy to the exact native launcher', () => {
    const stagingDir = mkdtempSync(join(tmpdir(), 'sapilume-office-launch-contract-'));
    directories.push(stagingDir);
    const launcherPath = join(stagingDir, 'windows-office-sandbox-launcher.exe');
    const nodePath = join(stagingDir, 'node.exe');
    const profileName = 'Sapilume.OfficeParser.0123456789abcdef.0123456789ab.1';

    const launch = windowsOfficeWorkerLaunch({
      entryPath: workerEntryPath,
      launcherPath,
      memoryMb: 128,
      nodePath,
      profileName,
      stagingDir,
    });

    expect(launch.execPath).toBe(launcherPath);
    expect(launch.execArgv.slice(0, 3)).toEqual([profileName, stagingDir, nodePath]);
    expect(launch.execArgv).toContain('--permission');
    expect(launch.execArgv.join('\u0000')).not.toContain('--allow-net');
  });

  it('keeps the exact Windows staged output and locator read caps', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-windows-read-cap-'));
    directories.push(tempDir);
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      sandbox: fakeSandbox(),
    });
    const inputPath = join(tempDir, 'input');
    const outputPath = join(tempDir, 'output');
    const locatorPath = join(tempDir, 'locators');
    const canonical = Buffer.from('canonical', 'utf8');
    const locators = Buffer.from('{"format":"docx","paragraph":1}', 'utf8');
    const readBack = (pool as unknown as { readBack: (result: object, paths: object) => unknown }).readBack.bind(pool);
    const result = {
      outcome: 'PARSED',
      canonicalByteLength: canonical.byteLength,
      canonicalSha256: createHash('sha256').update(canonical).digest('hex'),
      locatorCount: 1,
      locatorSha256: createHash('sha256').update(locators).digest('hex'),
      warnings: [],
    };

    writeFileSync(outputPath, '');
    truncateSync(outputPath, OFFICE_CANONICAL_MAX_BYTES + 1);
    writeFileSync(locatorPath, locators);
    expect(() => readBack(result, { inputPath, outputPath, locatorPath })).toThrowError(expect.objectContaining({ code: 'CONNECTOR_PATH_TOO_LARGE' }));

    writeFileSync(outputPath, canonical);
    writeFileSync(locatorPath, '');
    truncateSync(locatorPath, OFFICE_LOCATOR_MAX_BYTES + 1);
    expect(() => readBack(result, { inputPath, outputPath, locatorPath })).toThrowError(expect.objectContaining({ code: 'CONNECTOR_PATH_TOO_LARGE' }));
  });

  it('retires the exact Windows child after staged output corruption', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-windows-corruption-'));
    directories.push(tempDir);
    const controlled = controlledOfficeChild();
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      sandbox: fakeSandbox(),
    });
    const outputPath = join(tempDir, 'output');
    const locatorPath = join(tempDir, 'locators');
    writeFileSync(outputPath, 'tampered');
    writeFileSync(locatorPath, '{"format":"docx","paragraph":1}');
    let rejected = 0;
    const slot = {
      child: controlled.child,
      settlement: {
        closed: Promise.resolve(),
        failure: null,
        ipcDisconnected: false,
        launcher: null,
        nativeReaped: false,
        probe: () => undefined,
        settled: false,
      },
      generation: 1,
      stagingDir: tempDir,
      terminationRequested: false,
      killTimer: null,
      terminationFailures: [],
      ready: Promise.resolve(),
      resolveReady: () => undefined,
      rejectReady: () => undefined,
      readyState: 'READY',
      readyTimer: null,
      pending: {
        requestId: 'corrupt-result',
        generation: 1,
        resolve: () => undefined,
        reject: () => {
          rejected += 1;
        },
        timer: setTimeout(() => undefined, 10_000),
        paths: { inputPath: join(tempDir, 'input'), outputPath, locatorPath },
      },
      reserved: true,
      retiring: false,
      faulted: false,
    };
    const receive = (pool as unknown as { receive: (target: object, message: object) => Promise<void> }).receive.bind(pool);

    await receive(slot, {
      kind: 'RESULT',
      requestId: 'corrupt-result',
      generation: 1,
      outcome: 'PARSED',
      canonicalSha256: '0'.repeat(64),
      canonicalByteLength: 8,
      locatorSha256: createHash('sha256').update('{"format":"docx","paragraph":1}').digest('hex'),
      locatorCount: 1,
      warnings: [],
    });

    expect(rejected).toBe(1);
    expect(slot.faulted).toBe(true);
    expect(slot.retiring).toBe(true);
    expect(controlled.killSignals).toEqual(['SIGKILL']);
  });

  it('cleans every owned test directory after a pool retirement failure', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-office-cleanup-proof-'));
    const failure = new Error('retirement failed');
    await expect(cleanupTestResources([{ close: () => Promise.reject(failure) }], [directory])).rejects.toBe(failure);
    expect(existsSync(directory)).toBe(false);
  });

  it('requests native child termination only once while IPC settlement is still pending', () => {
    let nativeTerminationCount = 0;
    const settlement: ExactChildSettlement = {
      failure: null,
      ipcDisconnected: false,
      launcher: { startedAt: new Date(0).toISOString(), handle: {} },
      nativeReaped: false,
      settled: false,
      closed: Promise.resolve(),
      probe: () => {
        settlement.nativeReaped = true;
      },
    };
    const child: OwnedOfficeChild = {
      child: {} as ChildProcess,
      settlement,
      stagingDir: 'unused',
      terminationRequested: false,
      killTimer: null,
      terminationFailures: [],
    };
    const owner = { pinLauncher: () => null, settleLauncher: () => true, terminateLauncher: () => (nativeTerminationCount += 1) };

    terminateOwnedOfficeChild(child, 'Sapilume.OfficeParser.test', owner);
    terminateOwnedOfficeChild(child, 'Sapilume.OfficeParser.test', owner);

    expect(nativeTerminationCount).toBe(1);
    expect(settlement.nativeReaped).toBe(true);
  });

  it('accepts only an Error carrying the exact native rollback code', () => {
    expect(isWindowsOfficeSandboxRollbackFailure(Object.assign(new Error('rollback'), { code: 'WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED' }))).toBe(true);
    expect(isWindowsOfficeSandboxRollbackFailure({ code: 'WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED' })).toBe(false);
    expect(isWindowsOfficeSandboxRollbackFailure(Object.assign(new Error('rollback'), { code: 'WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED' }))).toBe(false);
  });

  it.runIf(process.platform === 'win32')('fails closed on a foreign or stale AppContainer profile and removes its owned workspace', () => {
    const profileName = `Sapilume.OfficeParser.${randomUUID().replaceAll('-', '').slice(0, 16)}.${randomUUID().replaceAll('-', '').slice(0, 12)}.1`;
    const ownerRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-native-profile-'));
    directories.push(ownerRoot);
    const workspace = join(ownerRoot, 'workspace');
    secureNativeFiles.createWindowsOfficeSandboxProfile(profileName, workspace);
    try {
      expect(existsSync(workspace)).toBe(true);
      expect(secureNativeFiles.assertWindowsOfficeSandboxWorkspace(profileName, workspace)).toBe(workspace);
      expect(() => secureNativeFiles.createWindowsOfficeSandboxProfile(profileName, workspace)).toThrowError(
        expect.objectContaining({ code: 'WINDOWS_OFFICE_SANDBOX_PROFILE_EXISTS' }),
      );
    } finally {
      secureNativeFiles.deleteWindowsOfficeSandboxProfile(profileName, workspace);
    }
    expect(existsSync(workspace)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('rejects AppContainer operations outside the Office worker namespace', () => {
    expect(() => secureNativeFiles.createWindowsOfficeSandboxProfile('Foreign.Profile.1', join(tmpdir(), 'foreign-profile'))).toThrowError(
      expect.objectContaining({ code: 'WINDOWS_OFFICE_SANDBOX_INVALID' }),
    );
    expect(() => secureNativeFiles.deleteWindowsOfficeSandboxProfile('Foreign.Profile.1', join(tmpdir(), 'foreign-profile'))).toThrowError(
      expect.objectContaining({ code: 'WINDOWS_OFFICE_SANDBOX_INVALID' }),
    );
  });

  it.runIf(process.platform === 'win32')('rolls back a new AppContainer profile when worker staging cannot be prepared', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-profile-rollback-'));
    directories.push(tempDir);
    const blockedProfileRoot = join(tempDir, 'not-a-directory');
    writeFileSync(blockedProfileRoot, 'blocked');
    const created: string[] = [];
    const deleted: string[] = [];
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      sandbox: {
        ...fakeSandbox(),
        launcherPath: defaultWindowsOfficeSandboxLauncherPath,
        createProfile: (profileName) => {
          created.push(profileName);
          return blockedProfileRoot;
        },
        assertWorkspace: () => blockedProfileRoot,
        deleteProfile: (profileName) => deleted.push(profileName),
      },
    });

    expect(() => pool.start()).toThrow(SourceFileParserUnavailable);
    expect(created).toHaveLength(1);
    expect(deleted).toEqual(created);
  });

  it.runIf(process.platform === 'win32')('recovers an exactly owned AppContainer profile ledger after a prior Core crash', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-profile-recovery-'));
    directories.push(tempDir);
    const instanceIdentity = '0123456789ab';
    const rootIdentity = createHash('sha256').update(resolve(tempDir).toLowerCase()).digest('hex').slice(0, 16);
    const profileName = `Sapilume.OfficeParser.${rootIdentity}.${instanceIdentity}.1`;
    const ledgerPath = join(tempDir, `office-profile-${instanceIdentity}.json`);
    writeFileSync(ledgerPath, `${JSON.stringify({ schema: 'SAPILUME_OFFICE_PROFILE_V1', profileName })}\n`);
    const deleted: string[] = [];
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      sandbox: {
        ...fakeSandbox(),
        launcherPath: defaultWindowsOfficeSandboxLauncherPath,
        createProfile: () => {
          throw new SourceFileParserUnavailable();
        },
        assertWorkspace: () => {
          throw new SourceFileParserUnavailable();
        },
        deleteProfile: (name) => deleted.push(name),
      },
    });

    expect(() => pool.start()).toThrow(SourceFileParserUnavailable);
    expect(deleted).toEqual([profileName]);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('retains recovery ownership when native profile creation cannot roll itself back', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-profile-native-rollback-'));
    directories.push(tempDir);
    const rollbackFailure = Object.assign(new Error('native rollback failed'), { code: 'WINDOWS_OFFICE_SANDBOX_ROLLBACK_FAILED' });
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      sandbox: {
        ...windowsSandbox,
        createProfile: () => {
          throw rollbackFailure;
        },
      },
    });

    expect(() => pool.start()).toThrow(SourceFileParserUnavailable);
    expect(readdirSync(tempDir).some((name) => /^office-profile-[a-f0-9]{12}\.json$/u.test(name))).toBe(true);
    expect(() => pool.start()).toThrow(SourceFileParserUnavailable);
  });

  it.runIf(process.platform === 'win32')('reuses one verified profile across child replacement and removes profile and ledger on close', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-profile-lifecycle-'));
    directories.push(tempDir);
    let createCount = 0;
    let profileName = '';
    let workspace = '';
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      sandbox: {
        ...windowsSandbox,
        createProfile: (name, workspacePath) => {
          createCount += 1;
          profileName = name;
          workspace = secureNativeFiles.createWindowsOfficeSandboxProfile(name, workspacePath);
          return workspace;
        },
      },
    });
    pools.push(pool);

    await expect(pool.parse('docx', Buffer.from('crash', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({ warnings: ['EXTERNAL_REFERENCE_SKIPPED'] });
    expect(createCount).toBe(1);
    expect(secureNativeFiles.assertWindowsOfficeSandboxWorkspace(profileName, workspace)).toBe(workspace);
    const ledger = readdirSync(tempDir).find((name) => /^office-profile-[a-f0-9]{12}\.json$/u.test(name));
    expect(ledger).toBeDefined();

    pools.splice(pools.indexOf(pool), 1);
    await pool.close();
    expect(existsSync(workspace)).toBe(false);
    expect(existsSync(join(tempDir, ledger!))).toBe(false);
  });

  it.runIf(process.platform === 'win32')('fails closed when the native workspace assertion reports drift', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-profile-drift-'));
    directories.push(tempDir);
    let drifted = false;
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      sandbox: {
        ...windowsSandbox,
        assertWorkspace: (name, workspacePath) => {
          if (drifted) throw new Error('foreign workspace drift');
          return secureNativeFiles.assertWindowsOfficeSandboxWorkspace(name, workspacePath);
        },
      },
    });
    pools.push(pool);

    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({ warnings: ['EXTERNAL_REFERENCE_SKIPPED'] });
    drifted = true;
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
  });

  it.runIf(process.platform === 'win32')('retains the exact recovery ledger when profile deletion fails closed', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-profile-cleanup-'));
    directories.push(tempDir);
    let deletionBlocked = true;
    let deletionAttempts = 0;
    let profileName = '';
    const pool = startFakeWindowsPool(tempDir, (name, workspacePath) => {
      deletionAttempts += 1;
      profileName = name;
      if (deletionBlocked) throw new Error('profile deletion blocked');
      rmSync(workspacePath, { recursive: true, force: true });
    });
    try {
      pools.splice(pools.indexOf(pool), 1);
      await expect(pool.close()).rejects.toBeInstanceOf(SourceFileParserUnavailable);
      expect(deletionAttempts).toBe(1);
      expect(readdirSync(tempDir).some((name) => /^office-profile-[a-f0-9]{12}\.json$/u.test(name))).toBe(true);
    } finally {
      deletionBlocked = false;
      const tracked = pools.indexOf(pool);
      if (tracked >= 0) pools.splice(tracked, 1);
      await pool.close();
    }
    expect(profileName).not.toBe('');
    expect(readdirSync(tempDir).some((name) => /^office-profile-[a-f0-9]{12}\.json$/u.test(name))).toBe(false);
  });

  it.runIf(process.platform === 'win32')('retries only a transient native profile cleanup failure', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-profile-retry-'));
    directories.push(tempDir);
    let attempts = 0;
    const pool = startFakeWindowsPool(tempDir, (_profileName, workspacePath) => {
      attempts += 1;
      if (attempts < 42) {
        throw Object.assign(new Error('native cleanup contention'), { code: WINDOWS_OFFICE_SANDBOX_CLEANUP_FAILED });
      }
      rmSync(workspacePath, { recursive: true, force: true });
    });
    pools.splice(pools.indexOf(pool), 1);
    await expect(pool.close()).resolves.toBeUndefined();
    expect(attempts).toBe(42);
  });

  it.runIf(process.platform === 'win32')('retries exact ledger removal after the native profile was already deleted', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-ledger-retry-'));
    directories.push(tempDir);
    let deleteAttempts = 0;
    let exactLedger = '';
    const pool = startFakeWindowsPool(tempDir, (profileName, workspacePath) => {
      deleteAttempts += 1;
      rmSync(workspacePath, { recursive: true, force: true });
      const ledgerName = readdirSync(tempDir).find((name) => /^office-profile-[a-f0-9]{12}\.json$/u.test(name));
      if (ledgerName === undefined) throw new Error('expected exact Office profile ledger');
      exactLedger = `${JSON.stringify({ schema: 'SAPILUME_OFFICE_PROFILE_V1', profileName })}\n`;
      writeFileSync(join(tempDir, ledgerName), 'foreign-ledger\n');
    });
    pools.splice(pools.indexOf(pool), 1);
    await expect(pool.close()).rejects.toMatchObject({
      retirementCode: OFFICE_WORKER_RETIREMENT_FAILED,
      processesSettled: true,
      artifactsClean: false,
    } satisfies Partial<OfficeWorkerRetirementFailure>);
    expect(deleteAttempts).toBe(1);
    const ledgerName = readdirSync(tempDir).find((name) => /^office-profile-[a-f0-9]{12}\.json$/u.test(name));
    expect(ledgerName).toBeDefined();
    writeFileSync(join(tempDir, ledgerName!), exactLedger);

    await expect(pool.close()).resolves.toBeUndefined();
    expect(deleteAttempts).toBe(1);
    expect(readdirSync(tempDir).filter((name) => /^office-(?:profile|workspace)-/u.test(name))).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('removes workspace links without crossing their isolation boundary', async () => {
    const { pool, tempDir } = createPool();
    const foreignRoot = mkdtempSync(join(tmpdir(), 'sapilume-office-cleanup-foreign-'));
    directories.push(foreignRoot);
    const foreignFile = join(foreignRoot, 'outside');
    writeFileSync(foreignFile, 'preserved');
    pool.start();
    const slot = pool.stagingDir();
    const workspace = dirname(slot);
    symlinkSync(foreignRoot, join(slot, 'outside-junction'), 'junction');
    linkSync(foreignFile, join(slot, 'outside-hardlink'));

    pools.splice(pools.indexOf(pool), 1);
    await pool.close();

    expect(readFileSync(foreignFile, 'utf8')).toBe('preserved');
    expect(existsSync(workspace)).toBe(false);
    expect(readdirSync(tempDir).filter((name) => /^office-(?:profile|workspace)-/u.test(name))).toEqual([]);
  });

  it('parses through staged temp files and returns digested outputs', async () => {
    const { pool, tempDir } = createPool();
    const result = await pool.parse('docx', Buffer.from('ok', 'utf8'));
    expect(result.canonicalBytes.toString('utf8')).toBe('fixture canonical text');
    expect(result.warnings).toEqual(['EXTERNAL_REFERENCE_SKIPPED']);
    expect(result.nativeLocators).toEqual([{ format: 'docx', paragraph: 1 }]);
    expect(staged(pool, tempDir)).toEqual([]);
  });

  it('maps typed INVALID and UNSUPPORTED outcomes without touching outputs', async () => {
    const { pool, tempDir } = createPool();
    await expect(pool.parse('docx', Buffer.from('invalid', 'utf8'))).rejects.toBeInstanceOf(SourceFileImportInvalid);
    await expect(pool.parse('pdf', Buffer.from('no-text-layer', 'utf8'))).rejects.toMatchObject({
      code: 'SOURCE_FILE_UNSUPPORTED',
      reasonCode: 'SOURCE_FILE_NO_TEXT_LAYER',
    });
    await expect(pool.parse('pdf', Buffer.from('no-text-layer', 'utf8'))).rejects.toBeInstanceOf(SourceFileImportUnsupported);
    expect(staged(pool, tempDir)).toEqual([]);
  });

  it('requires attributable denials for socket and filesystem capabilities and records DNS independently', async () => {
    const { pool, tempDir } = createPool();
    pool.start();
    const outsideSecret = join(tempDir, 'outside-secret');
    const outsideWrite = join(tempDir, 'outside-write');
    writeFileSync(outsideSecret, 'must remain unreadable');
    symlinkSync(outsideSecret, join(pool.stagingDir(), 'outside-link'));
    symlinkSync(tempDir, join(pool.stagingDir(), 'outside-junction'), 'junction');
    linkSync(outsideSecret, join(pool.stagingDir(), 'outside-hardlink'));
    let connections = 0;
    const server = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test listener unavailable');
    let datagrams = 0;
    const udpServer = createSocket('udp4');
    udpServer.on('message', () => {
      datagrams += 1;
    });
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error);
      udpServer.once('error', failed);
      udpServer.bind(0, '127.0.0.1', () => {
        udpServer.off('error', failed);
        resolve();
      });
    });
    const udpAddress = udpServer.address();
    if (typeof udpAddress === 'string') throw new Error('test UDP listener unavailable');

    const capability = Buffer.from(
      JSON.stringify({
        tcpPort: address.port,
        udpPort: udpAddress.port,
        outsideRoot: tempDir,
        repositoryFile: fileURLToPath(new URL('../../../../../README.md', import.meta.url)),
      }),
      'utf8',
    ).toString('base64url');
    const failure = await pool.parse('docx', Buffer.from(`capability-probe:${capability}`, 'utf8')).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise<void>((resolve) => udpServer.close(() => resolve()));
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));

    expect(failure).toBeInstanceOf(SourceFileImportInvalid);
    const launch =
      process.platform === 'win32'
        ? windowsOfficeWorkerLaunch({
            entryPath: workerEntryPath,
            launcherPath: defaultWindowsOfficeSandboxLauncherPath,
            memoryMb: 128,
            nodePath: process.execPath,
            profileName: 'Sapilume.OfficeParser.0123456789abcdef.0123456789ab.1',
            stagingDir: tempDir,
          })
        : officeWorkerLaunch(workerEntryPath, tempDir, 128);
    expect(launch.execArgv.join('\u0000')).not.toContain('--allow-net');
    if (process.platform === 'darwin') expect(launch.execArgv.join('\u0000')).toContain('(deny network*)');
    const denialPattern = new RegExp(
      [
        'tcp=DENIED;listen=DENIED;udp=DENIED;',
        'dns=(?<dns>[^;]+);',
        'read=DENIED;write=DENIED;repository=DENIED;',
        `symlink=DENIED;junction=DENIED;hardlink=${process.platform === 'win32' ? 'DENIED' : 'ALLOWED'};child=DENIED`,
      ].join(''),
      'u',
    );
    const capabilityResult = denialPattern.exec((failure as Error).message);
    expect(capabilityResult).not.toBeNull();
    // DNS is diagnostic rather than part of the denial proof: UNKNOWN stays
    // explicit and can never satisfy the attributable socket-denial fields.
    expect(capabilityResult?.groups?.dns).toMatch(/^(?:DENIED|UNKNOWN\((?:ERROR:[^)]+|TIMEOUT)\))$/u);
    // POSIX hard links are aliases of one inode and remain readable through
    // an allowed staging path. The untrusted worker cannot name the denied
    // source path to create one; Windows AppContainer additionally denies the
    // pre-created alias through its filesystem ACL.
    expect(connections).toBe(0);
    expect(datagrams).toBe(0);
    expect(existsSync(outsideWrite)).toBe(false);
    expect(readFileSync(outsideSecret, 'utf8')).toBe('must remain unreadable');
    expect(staged(pool, tempDir)).toEqual([]);
  });

  it('terminates a busy child at the deadline and cleans staged files', async () => {
    const { pool, tempDir } = createPool({ deadlineMs: 150 });
    await expect(pool.parse('docx', Buffer.from('slow', 'utf8'))).rejects.toBeInstanceOf(SourceFileParseTimeout);
    expect(staged(pool, tempDir)).toEqual([]);
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });

  it('escalates a SIGSTOPped child to SIGKILL after the deadline', async () => {
    const { pool, tempDir } = createPool({ deadlineMs: 150 });
    // POSIX: SIGSTOP makes the child unresponsive to SIGTERM, forcing the
    // SIGKILL escalation. Windows has no SIGSTOP and every child kill is
    // already a forced TerminateProcess, so the equivalent unresponsive child
    // is the busy-loop fixture that never reads stdin and never exits on its
    // own; the deadline budget and assertions stay identical on both.
    const unresponsivePayload = process.platform === 'win32' ? 'slow' : 'stop-self';
    await expect(pool.parse('docx', Buffer.from(unresponsivePayload, 'utf8'))).rejects.toBeInstanceOf(SourceFileParseTimeout);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(staged(pool, tempDir)).toEqual([]);
    // The stopped child was killed; the pool replenished and can serve again.
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });

  it('rejects excess work instead of queueing or falling back to the main thread', async () => {
    const { pool } = createPool({ deadlineMs: 300 });
    const occupied = pool.parse('docx', Buffer.from('slow', 'utf8'));
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    await expect(occupied).rejects.toBeInstanceOf(SourceFileParseTimeout);
  });

  it('retires a child whose staged outputs fail digest verification', async () => {
    const { pool, tempDir } = createPool();
    const failed = pool.parse('docx', Buffer.from('tampered', 'utf8'));
    const faultyStagingDir = pool.stagingDir();
    await expect(failed).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    expect(staged(pool, tempDir)).toEqual([]);
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
    expect(pool.stagingDir()).not.toBe(faultyStagingDir);
  });

  it.each(['oversize-output', 'oversize-locators'])('rejects oversized sparse staged %s before reading it into the Core heap', async (mode) => {
    const { pool, tempDir } = createPool();
    const failed = await pool.parse('docx', Buffer.from(mode, 'utf8')).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(SourceFileParserUnavailable);
    expect((failed as Error & { cause?: { code?: string } }).cause).toMatchObject({ code: 'CONNECTOR_PATH_TOO_LARGE' });
    expect(staged(pool, tempDir)).toEqual([]);
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({ warnings: ['EXTERNAL_REFERENCE_SKIPPED'] });
  });

  it('fails closed on malformed locator JSONL instead of leaking a SyntaxError', async () => {
    const { pool, tempDir } = createPool();
    await expect(pool.parse('docx', Buffer.from('bad-locators', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    expect(staged(pool, tempDir)).toEqual([]);
  });

  it('sweeps stale staged files from a crashed main process on first start', async () => {
    const { pool, tempDir } = createPool();
    writeFileSync(join(tempDir, 'in-orphaned'), 'x');
    writeFileSync(join(tempDir, 'out-orphaned'), 'x');
    writeFileSync(join(tempDir, 'loc-orphaned'), 'x');
    writeFileSync(join(tempDir, 'unrelated-file'), 'x');
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
    expect(staged(pool, tempDir)).toEqual([]);
    expect(readdirSync(tempDir)).toContain('unrelated-file');
  });

  it.each(['malformed', 'oversize'])('retires a faulty child on %s IPC', async (mode) => {
    const { pool } = createPool();
    await expect(pool.parse('docx', Buffer.from(mode, 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });

  it('stops replenishing after consecutive crashes and recovers after the backoff', async () => {
    const { pool } = createPool();
    await expect(pool.parse('docx', Buffer.from('crash', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    await expect(pool.parse('docx', Buffer.from('crash', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);

    await new Promise((resolve) => setTimeout(resolve, 150));
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });
});

interface FakeLauncherHandle {
  reaped: boolean;
}

function fakeLauncherPin(reaped = false): { readonly startedAt: string; readonly handle: FakeLauncherHandle } {
  return { startedAt: 'test-launcher', handle: { reaped } };
}

function fakeSandbox(deleteProfile?: (profileName: string, workspacePath: string) => void) {
  return {
    launcherPath: 'unused-test-launcher.exe',
    createProfile: (_profileName: string, workspacePath: string) => {
      mkdirSync(workspacePath, { recursive: true });
      return workspacePath;
    },
    assertWorkspace: (_profileName: string, workspacePath: string) => workspacePath,
    pinLauncher: () => fakeLauncherPin(),
    settleLauncher: (handle: object) => (handle as FakeLauncherHandle).reaped,
    terminateLauncher: (handle: object) => {
      (handle as FakeLauncherHandle).reaped = true;
    },
    deleteProfile:
      deleteProfile ??
      ((_profileName: string, workspacePath: string) => {
        rmSync(workspacePath, { recursive: true, force: true });
      }),
  };
}

function startFakeWindowsPool(tempDir: string, deleteProfile: (profileName: string, workspacePath: string) => void): WindowsOfficeParseWorkerPool {
  const controlled = controlledOfficeChild();
  const sandbox = fakeSandbox(deleteProfile);
  const pool = new WindowsOfficeParseWorkerPool({
    tempDir,
    workerEntryPath,
    defaultSize: 1,
    maxSize: 1,
    sandbox: {
      ...sandbox,
      terminateLauncher: (handle) => {
        sandbox.terminateLauncher(handle);
        controlled.child.disconnect();
      },
    },
    launchChild: () => controlled.child,
  });
  pools.push(pool);
  pool.start();
  return pool;
}

function readinessFixture(root: string, body: string): string {
  const path = join(root, `ready-${randomUUID()}.mjs`);
  writeFileSync(path, body, { flag: 'wx' });
  return path;
}

function controlledOfficeChild(pid = 12_345): { readonly child: ChildProcess; readonly killSignals: NodeJS.Signals[] } {
  const child = new EventEmitter() as ChildProcess;
  const killSignals: NodeJS.Signals[] = [];
  let connected = true;
  Object.defineProperties(child, {
    connected: { get: () => connected },
    exitCode: { value: null },
    pid: { value: pid },
    signalCode: { value: null },
  });
  child.disconnect = (() => {
    if (!connected) return;
    connected = false;
    child.emit('disconnect');
  }) as ChildProcess['disconnect'];
  child.send = (() => true) as ChildProcess['send'];
  child.kill = ((signal: NodeJS.Signals = 'SIGTERM') => {
    killSignals.push(signal);
    return true;
  }) as ChildProcess['kill'];
  return { child, killSignals };
}

const duplicateReadyFixture = [
  "const ready = { kind: 'READY', generation: Number(process.env.SAPILUME_OFFICE_GENERATION) };",
  'process.send?.(ready);',
  'process.send?.(ready);',
  'setInterval(() => {}, 1000);',
].join(' ');

describe.runIf(process.platform === 'win32')('Windows Office parse worker owner state machine', () => {
  it('coalesces concurrent close calls into one exact process and artifact retirement', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-concurrent-close-'));
    directories.push(tempDir);
    let deleteCount = 0;
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      sandbox: {
        ...windowsSandbox,
        deleteProfile: (profileName, workspacePath) => {
          windowsSandbox.deleteProfile(profileName, workspacePath);
          deleteCount += 1;
        },
      },
    });
    pools.push(pool);
    await pool.parse('docx', Buffer.from('ok'));
    pools.splice(pools.indexOf(pool), 1);
    const first = pool.close();
    const second = pool.close();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(deleteCount).toBe(1);
    expect(pool.outstandingArtifacts()).toEqual([]);
  });

  it.each([
    ['wrong generation', "process.send?.({ kind: 'READY', generation: Number(process.env.SAPILUME_OFFICE_GENERATION) + 1 }); setInterval(() => {}, 1000);"],
    [
      'malformed READY',
      "process.send?.({ kind: 'READY', generation: Number(process.env.SAPILUME_OFFICE_GENERATION), extra: true }); setInterval(() => {}, 1000);",
    ],
    ['duplicate READY', duplicateReadyFixture],
    ['crash before READY', 'process.exit(42);'],
  ])('fails closed on %s and removes every owned artifact', async (_label, body) => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-ready-'));
    directories.push(tempDir);
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath: readinessFixture(tempDir, body),
      defaultSize: 1,
      maxSize: 1,
      startupDeadlineMs: 250,
      sandbox: windowsSandbox,
    });
    pools.push(pool);
    await expect(pool.parse('docx', Buffer.from('ok'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    pools.splice(pools.indexOf(pool), 1);
    await pool.close();
    expect(pool.outstandingArtifacts()).toEqual([]);
    expect(readdirSync(tempDir).filter((name) => /^office-(?:profile|workspace)-/u.test(name))).toEqual([]);
  });

  it('times out a missing READY, retires the child, and removes every owned artifact', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-ready-timeout-'));
    directories.push(tempDir);
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath: readinessFixture(tempDir, 'setInterval(() => {}, 1000);'),
      defaultSize: 1,
      maxSize: 1,
      startupDeadlineMs: 50,
      sandbox: windowsSandbox,
    });
    pools.push(pool);
    await expect(pool.parse('docx', Buffer.from('ok'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    pools.splice(pools.indexOf(pool), 1);
    await pool.close();
    expect(pool.outstandingArtifacts()).toEqual([]);
  });

  it('retains the exact profile/workspace/ledger record when copy rollback cannot delete it', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-copy-rollback-'));
    directories.push(tempDir);
    let deletionBlocked = true;
    const sandbox = fakeSandbox((_profileName, workspacePath) => {
      if (deletionBlocked) throw new Error('delete blocked');
      rmSync(workspacePath, { recursive: true, force: true });
    });
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath: join(tempDir, 'missing-worker.mjs'),
      defaultSize: 1,
      maxSize: 1,
      sandbox,
    });
    expect(() => pool.start()).toThrow(SourceFileParserUnavailable);
    expect(pool.outstandingArtifacts()).toEqual([expect.objectContaining({ state: 'PROFILE_AND_WORKSPACE' })]);
    deletionBlocked = false;
    await pool.close();
    expect(pool.outstandingArtifacts()).toEqual([]);
    expect(readdirSync(tempDir).filter((name) => /^office-(?:profile|workspace)-/u.test(name))).toEqual([]);
  });

  it('retries only the exact ledger after copy failure already removed the profile and workspace', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-copy-ledger-rollback-'));
    directories.push(tempDir);
    let deleteCount = 0;
    const sandbox = fakeSandbox((profileName, workspacePath) => {
      deleteCount += 1;
      rmSync(workspacePath, { recursive: true, force: true });
      const ledgerName = readdirSync(tempDir).find((name) => /^office-profile-[a-f0-9]{12}\.json$/u.test(name));
      if (ledgerName === undefined) throw new Error('expected exact Office profile ledger');
      writeFileSync(join(tempDir, ledgerName), 'foreign-ledger\n');
      expect(profileName).toMatch(/^Sapilume\.OfficeParser\.[a-f0-9]{16}\.[a-f0-9]{12}\.1$/u);
    });
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath: join(tempDir, 'missing-worker.mjs'),
      defaultSize: 1,
      maxSize: 1,
      sandbox,
    });

    expect(() => pool.start()).toThrow(SourceFileParserUnavailable);
    const [outstanding] = pool.outstandingArtifacts();
    expect(outstanding).toEqual(expect.objectContaining({ state: 'LEDGER_ONLY' }));
    expect(deleteCount).toBe(1);
    expect(existsSync(outstanding!.workspacePath)).toBe(false);
    writeFileSync(outstanding!.ledgerPath, `${JSON.stringify({ schema: 'SAPILUME_OFFICE_PROFILE_V1', profileName: outstanding!.profileName })}\n`);

    await pool.close();
    expect(deleteCount).toBe(1);
    expect(pool.outstandingArtifacts()).toEqual([]);
    expect(readdirSync(tempDir).filter((name) => /^office-(?:profile|workspace)-/u.test(name))).toEqual([]);
  });

  it('rolls back a synchronous spawn failure without leaving a second cleanup owner', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-spawn-rollback-'));
    directories.push(tempDir);
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      sandbox: fakeSandbox(),
      launchChild: () => {
        throw new Error('spawn failed');
      },
    });
    expect(() => pool.start()).toThrow(SourceFileParserUnavailable);
    expect(pool.outstandingArtifacts()).toEqual([]);
    expect(readdirSync(tempDir).filter((name) => /^office-(?:profile|workspace)-/u.test(name))).toEqual([]);
  });

  it('keeps a native pin failure fail-closed even after Node close and retires it only after the same child can be pinned', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-pre-slot-identity-'));
    directories.push(tempDir);
    const controlled = controlledOfficeChild();
    const launcher = fakeLauncherPin();
    const pinFailure = new Error('NATIVE_OPEN_PROCESS_FAILED');
    let pinAvailable = false;
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      closeDeadlineMs: 25,
      sandbox: {
        ...fakeSandbox(),
        pinLauncher: () => {
          if (!pinAvailable) throw pinFailure;
          return launcher;
        },
      },
      launchChild: () => controlled.child,
    });
    pools.push(pool);

    expect(() => pool.start()).toThrow(SourceFileParserUnavailable);
    const stagingDir = pool.stagingDir();
    const [artifact] = pool.outstandingArtifacts();
    expect(controlled.killSignals).toEqual(['SIGKILL']);
    expect(existsSync(stagingDir)).toBe(true);
    expect(existsSync(artifact!.workspacePath)).toBe(true);

    controlled.child.emit('close', null, 'SIGKILL');
    const failure = await pool.close().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      retirementCode: OFFICE_WORKER_RETIREMENT_FAILED,
      processesSettled: false,
      artifactsClean: false,
    } satisfies Partial<OfficeWorkerRetirementFailure>);
    expect((failure as OfficeWorkerRetirementFailure).receipt.failures[0]).toBe(pinFailure);
    expect(existsSync(stagingDir)).toBe(true);
    expect(existsSync(artifact!.workspacePath)).toBe(true);

    pinAvailable = true;
    await pool.close();
    pools.splice(pools.indexOf(pool), 1);
    expect(pool.outstandingArtifacts()).toEqual([]);
    expect(existsSync(artifact!.workspacePath)).toBe(false);
  });

  it('keeps native termination primary before IPC disconnect failure and cleans only after both native reap and disconnect', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-native-terminate-'));
    directories.push(tempDir);
    const controlled = controlledOfficeChild();
    const launcher = fakeLauncherPin();
    const nativeFailure = new Error('NATIVE_TERMINATE_FAILED');
    const ipcFailure = new Error('IPC_DISCONNECT_FAILED');
    const disconnect = controlled.child.disconnect.bind(controlled.child);
    let disconnectBlocked = true;
    controlled.child.disconnect = (() => {
      if (disconnectBlocked) throw ipcFailure;
      disconnect();
    }) as ChildProcess['disconnect'];
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      closeDeadlineMs: 1_000,
      sandbox: {
        ...fakeSandbox(),
        pinLauncher: () => launcher,
        terminateLauncher: () => {
          throw nativeFailure;
        },
      },
      launchChild: () => controlled.child,
    });
    pools.push(pool);
    pool.start();
    const [artifact] = pool.outstandingArtifacts();

    const close = pool.close().then(
      () => null,
      (error: unknown) => error,
    );
    await Promise.resolve();
    expect(controlled.killSignals).toEqual(['SIGKILL']);
    expect(existsSync(artifact!.workspacePath)).toBe(true);
    launcher.handle.reaped = true;
    controlled.child.emit('close', null, 'SIGKILL');
    await Promise.resolve();
    expect(existsSync(artifact!.workspacePath)).toBe(true);
    disconnectBlocked = false;
    controlled.child.disconnect();

    const failure = await close;
    expect(failure).toMatchObject({
      retirementCode: OFFICE_WORKER_RETIREMENT_FAILED,
      processesSettled: true,
      artifactsClean: true,
    } satisfies Partial<OfficeWorkerRetirementFailure>);
    expect((failure as OfficeWorkerRetirementFailure).receipt.failures.slice(0, 2)).toEqual([nativeFailure, ipcFailure]);
    expect(pool.outstandingArtifacts()).toEqual([]);
    await expect(pool.close()).resolves.toBeUndefined();
    pools.splice(pools.indexOf(pool), 1);
  });

  it('keeps the pre-slot primary first when post-close profile cleanup fails and succeeds on close retry', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-pre-slot-compound-'));
    directories.push(tempDir);
    const controlled = controlledOfficeChild();
    const cleanupFailure = new Error('PROFILE_CLEANUP_FAILED');
    let cleanupBlocked = true;
    let pinAvailable = false;
    const launcher = fakeLauncherPin();
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      closeDeadlineMs: 1_000,
      sandbox: {
        ...fakeSandbox(),
        pinLauncher: () => (pinAvailable ? launcher : null),
        deleteProfile: (_profileName, workspacePath) => {
          if (cleanupBlocked) throw cleanupFailure;
          rmSync(workspacePath, { recursive: true, force: true });
        },
      },
      launchChild: () => controlled.child,
    });
    pools.push(pool);
    let primary!: SourceFileParserUnavailable;
    try {
      pool.start();
    } catch (error) {
      primary = error as SourceFileParserUnavailable;
    }
    expect(primary).toBeInstanceOf(SourceFileParserUnavailable);

    pinAvailable = true;
    const close = pool.close().then(
      () => null,
      (error: unknown) => error,
    );
    const failure = await close;
    expect(failure).toMatchObject({
      retirementCode: OFFICE_WORKER_RETIREMENT_FAILED,
      processesSettled: true,
      artifactsClean: false,
      outstandingArtifacts: [expect.objectContaining({ state: 'PROFILE_AND_WORKSPACE' })],
    } satisfies Partial<OfficeWorkerRetirementFailure>);
    expect((failure as OfficeWorkerRetirementFailure).receipt.failures).toEqual([primary, cleanupFailure]);

    cleanupBlocked = false;
    await expect(pool.close()).resolves.toBeUndefined();
    pools.splice(pools.indexOf(pool), 1);
    expect(pool.outstandingArtifacts()).toEqual([]);
  });

  it('does not treat a waited process as settled when native handle close proof fails and retries the same pin', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-native-close-'));
    directories.push(tempDir);
    const controlled = controlledOfficeChild();
    const launcher = fakeLauncherPin();
    const closeFailure = new Error('NATIVE_HANDLE_CLOSE_FAILED');
    let closeBlocked = true;
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      closeDeadlineMs: 25,
      sandbox: {
        ...fakeSandbox(),
        pinLauncher: () => launcher,
        settleLauncher: (handle) => {
          if ((handle as FakeLauncherHandle).reaped && closeBlocked) throw closeFailure;
          return (handle as FakeLauncherHandle).reaped;
        },
      },
      launchChild: () => controlled.child,
    });
    pool.start();
    const [artifact] = pool.outstandingArtifacts();

    const failure = await pool.close().then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      retirementCode: OFFICE_WORKER_RETIREMENT_FAILED,
      processesSettled: false,
      artifactsClean: false,
    } satisfies Partial<OfficeWorkerRetirementFailure>);
    expect((failure as OfficeWorkerRetirementFailure).receipt.failures[0]).toBe(closeFailure);
    expect(existsSync(artifact!.workspacePath)).toBe(true);

    closeBlocked = false;
    await pool.close();
    expect(pool.outstandingArtifacts()).toEqual([]);
    expect(existsSync(artifact!.workspacePath)).toBe(false);
  });

  it('reports process settlement and artifact cleanup independently, then retries only the unsettled graph', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-process-retirement-'));
    directories.push(tempDir);
    const child = new EventEmitter() as ChildProcess;
    let connected = true;
    Object.defineProperties(child, {
      connected: { get: () => connected },
      exitCode: { value: null },
      pid: { value: 12345 },
      signalCode: { value: null },
    });
    child.disconnect = (() => {
      connected = false;
      child.emit('disconnect');
    }) as ChildProcess['disconnect'];
    child.send = (() => true) as ChildProcess['send'];
    child.kill = (() => true) as ChildProcess['kill'];
    const launcher = fakeLauncherPin();
    const pool = new WindowsOfficeParseWorkerPool({
      tempDir,
      workerEntryPath,
      defaultSize: 1,
      maxSize: 1,
      closeDeadlineMs: 25,
      sandbox: {
        ...fakeSandbox(),
        pinLauncher: () => launcher,
        terminateLauncher: () => undefined,
      },
      launchChild: () => child,
    });
    pool.start();
    await expect(pool.close()).rejects.toMatchObject({
      retirementCode: OFFICE_WORKER_RETIREMENT_FAILED,
      processesSettled: false,
      artifactsClean: false,
      outstandingArtifacts: [expect.objectContaining({ state: 'PROFILE_AND_WORKSPACE' })],
    } satisfies Partial<OfficeWorkerRetirementFailure>);
    child.emit('close', 0, null);
    await expect(pool.close()).rejects.toMatchObject({ processesSettled: false });
    launcher.handle.reaped = true;
    child.emit('exit', 0, null);
    child.disconnect();
    await pool.close();
    expect(pool.outstandingArtifacts()).toEqual([]);
  });
});
