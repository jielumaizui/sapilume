import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexPluginTemplatesDir, defaultCodexBridgeMainPath } from '../../composition/paths.js';
import { windowsAgentCellCommand } from '../../test-support/windows-agent-cell.js';
import { type CliProcessResult, CliProcessRunner } from '../agent-connector/cli-process-runner.js';
import { codexProcessInvocation, ProcessCodexCliRunner, probeCodexCliVersion } from './codex-cli-process.js';
import { CodexPluginInstaller, marketplaceRenderArtifactPaths } from './codex-plugin-installer.js';
import { FileCodexPluginProbe } from './codex-plugin-probe.js';
import { WindowsCodexProbe } from './platform/windows-codex-probe.js';

const formalCodexCell =
  process.platform === 'win32' && process.env['SAPILUME_ALLOW_WINDOWS_CI'] === '1' && process.env['SAPILUME_WINDOWS_CI_SUITE'] === 'codex';
const cellCommand = formalCodexCell ? windowsAgentCellCommand('codex') : null;
if (formalCodexCell && cellCommand === null) throw new Error('CODEX_WINDOWS_CI_CELL_COMMAND_MISSING');

type RunOutcome<T> = { readonly ok: true; readonly result: T } | { readonly ok: false; readonly error: unknown };

function observeRunCompletion<T>(run: Promise<T>): {
  readonly settled: Promise<RunOutcome<T>>;
  readonly current: () => RunOutcome<T> | null;
} {
  let observed: RunOutcome<T> | null = null;
  const settled = run.then(
    (result): RunOutcome<T> => (observed = { ok: true, result }),
    (error: unknown): RunOutcome<T> => (observed = { ok: false, error }),
  );
  return { settled, current: () => observed };
}

async function requireRunResult<T>(observation: ReturnType<typeof observeRunCompletion<T>>): Promise<T> {
  const outcome = observation.current() ?? (await observation.settled);
  if (!outcome.ok) throw outcome.error;
  return outcome.result;
}

function assertExpectedFormalCliSettlement(result: CliProcessResult): void {
  if (result.error === null) return;
  if (result.error.message === 'AGENT_CLI_PROCESS_ABORTED') return;
  const exitCode = (result.error as NodeJS.ErrnoException).code;
  if (typeof exitCode === 'number' && result.error.message === `AGENT_CLI_PROCESS_EXITED: ${exitCode}`) return;
  throw result.error;
}

function settleWithin<T>(completion: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CODEX_WINDOWS_CI_COMPLETION_OBSERVATION_TIMEOUT')), timeoutMs);
    void completion.then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function waitForMarkerOrCompletion(path: string, deadlineAtMs: number, completion: Promise<unknown>): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    const poll = (): void => {
      if (existsSync(path) || Date.now() >= deadlineAtMs) finish();
      else timer = setTimeout(poll, 100);
    };
    void completion.then(finish, finish);
    poll();
  });
}

describe('Codex Windows CI completion observation', () => {
  it('observes a rejected workload immediately without a delayed unhandled branch', async () => {
    const failure = new Error('synthetic formal workload rejection');
    const observation = observeRunCompletion<never>(Promise.reject(failure));

    await expect(settleWithin(observation.settled, 500)).resolves.toEqual({ ok: false, error: failure });
    expect(observation.current()).toEqual({ ok: false, error: failure });
    await expect(settleWithin(requireRunResult(observation), 500)).rejects.toBe(failure);
  });

  it('rejects a resolved cleanup failure instead of treating its marker as formal success', () => {
    const cleanupFailure = Object.assign(new Error('AGENT_CLI_PROCESS_CLOSE_TIMEOUT'), {
      code: 'AGENT_CLI_PROCESS_CLOSE_TIMEOUT',
      killed: true,
    });
    expect(() => assertExpectedFormalCliSettlement({ error: cleanupFailure, stdout: '', stderr: 'command output before cleanup failed' })).toThrow(
      cleanupFailure,
    );
  });

  it.each([
    [null, 'normal completion'],
    [Object.assign(new Error('AGENT_CLI_PROCESS_ABORTED'), { code: 'ABORT_ERR', killed: true }), 'intentional marker-boundary abort'],
    [Object.assign(new Error('AGENT_CLI_PROCESS_EXITED: 2'), { code: 2 }), 'expected rejected command exit'],
  ] as const)('accepts %s as %s without weakening cleanup failures', (error, _description) => {
    expect(() => assertExpectedFormalCliSettlement({ error, stdout: '', stderr: '' })).not.toThrow();
  });

  it('rejects an unexpected signal exit even though the direct child closed', () => {
    expect(() => assertExpectedFormalCliSettlement({ error: new Error('AGENT_CLI_PROCESS_EXITED: SIGKILL'), stdout: '', stderr: '' })).toThrow(
      'AGENT_CLI_PROCESS_EXITED: SIGKILL',
    );
  });
});

describe.skipIf(!formalCodexCell)('Codex Windows remote-CI integration', () => {
  let scratch: string;
  let codexHome: string;
  let marketplaceDir: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'sapilume-codex-windows-ci-'));
    codexHome = join(scratch, 'codex-home');
    marketplaceDir = join(scratch, 'marketplace');
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('probes, installs, repairs and removes the plugin with zero render/cache residue', {
    timeout: 180_000,
  }, async () => {
    const initial = await new WindowsCodexProbe(30_000, scratch, codexHome, () =>
      probeCodexCliVersion({ codexHome, executable: cellCommand!.executable, timeoutMs: 30_000 }),
    ).probeCodex();
    expect(initial.cli).toEqual({ version: '0.146.0', error: null });

    const expected = {
      nodePath: process.execPath,
      bridgeMainPath: defaultCodexBridgeMainPath,
      templatesDir: codexPluginTemplatesDir,
    };
    const installer = new CodexPluginInstaller(
      {
        ...expected,
        pluginVersion: '0.1.0',
      },
      new ProcessCodexCliRunner(60_000, cellCommand!.executable),
    );
    await installer.install(codexHome, marketplaceDir);
    await installer.install(codexHome, marketplaceDir);
    await expect(new FileCodexPluginProbe(codexHome, expected).probeCodexPlugin()).resolves.toMatchObject({
      pluginInstalled: true,
      pluginEnabled: true,
      mcpServerConfigured: true,
      error: null,
    });

    await installer.uninstall(codexHome);
    await expect(new FileCodexPluginProbe(codexHome, expected).probeCodexPlugin()).resolves.toMatchObject({
      marketplaceRegistered: false,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      error: null,
    });
    expect(marketplaceRenderArtifactPaths(marketplaceDir).filter((path) => path !== marketplaceDir && existsSync(path))).toEqual([]);
  });

  it.each(['removePlugin', 'uninstall'] as const)(
    'removes an unregistered owned cache through the real Windows CLI: %s',
    {
      timeout: 60_000,
    },
    async (operation) => {
      const installer = new CodexPluginInstaller(
        { templatesDir: codexPluginTemplatesDir, nodePath: process.execPath, bridgeMainPath: defaultCodexBridgeMainPath, pluginVersion: '0.1.0' },
        new ProcessCodexCliRunner(30_000, cellCommand!.executable),
      );
      installer.renderMarketplace(marketplaceDir);
      const cacheRoot = join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume');
      cpSync(join(marketplaceDir, 'plugins', 'sapilume'), join(cacheRoot, '0.1.0'), { recursive: true });
      writeFileSync(join(codexHome, 'config.toml'), '');
      expect(await installer.queryPluginCleanupState(codexHome)).toBe('PARTIAL_CONFLICT');
      await installer[operation](codexHome);
      expect(await installer.queryPluginCleanupState(codexHome)).toBe('ABSENT');
      expect(existsSync(cacheRoot)).toBe(false);
      await installer.removeMarketplace(codexHome, marketplaceDir);
      for (const path of marketplaceRenderArtifactPaths(marketplaceDir)) expect(existsSync(path)).toBe(false);
    },
  );

  it('runs the packaged Sapilume Hook only through explicit trust and removes every owned artifact', {
    timeout: 120_000,
  }, async () => {
    const dataDir = join(scratch, 'sapilume-data');
    const diagnosticsFile = join(dataDir, PLATFORM_DIAGNOSTICS_FILENAME);
    const installer = new CodexPluginInstaller(
      {
        templatesDir: codexPluginTemplatesDir,
        nodePath: process.execPath,
        bridgeMainPath: defaultCodexBridgeMainPath,
        pluginVersion: '0.1.0',
      },
      new ProcessCodexCliRunner(60_000, cellCommand!.executable),
    );
    await installer.install(codexHome, marketplaceDir);

    const run = async (extraArgs: readonly string[], markerDeadlineMs: number): Promise<{ markerWritten: boolean; stderr: string }> => {
      const invocation = codexProcessInvocation({
        args: ['exec', '--skip-git-repo-check', ...extraArgs, 'hi'],
        codexHome,
        executable: cellCommand!.executable,
      });
      const controller = new AbortController();
      const completion = new CliProcessRunner().run({
        invocation: {
          ...invocation,
          env: { ...invocation.env, SAPILUME_DATA_DIR: dataDir },
        },
        cwd: scratch,
        timeoutMs: markerDeadlineMs + 5_000,
        maxBuffer: 4 * 1024 * 1024,
        signal: controller.signal,
      });
      const observation = observeRunCompletion<CliProcessResult>(completion);
      const deadline = Date.now() + markerDeadlineMs;
      await waitForMarkerOrCompletion(diagnosticsFile, deadline, observation.settled);
      controller.abort();
      const result = await requireRunResult(observation);
      assertExpectedFormalCliSettlement(result);
      return { markerWritten: existsSync(diagnosticsFile), stderr: result.stderr };
    };

    const untrusted = await run([], 5_000);
    expect(untrusted.markerWritten).toBe(false);
    const trusted = await run(['--dangerously-bypass-hook-trust'], 30_000);
    expect(trusted.markerWritten, trusted.stderr).toBe(true);
    const markers = readFileSync(diagnosticsFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(markers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: 'codex-hook-bridge',
          eventKind: 'SESSION_END_WATCH',
        }),
      ]),
    );
    expect(JSON.stringify(markers)).not.toContain('hi');

    await installer.uninstall(codexHome);
    expect(marketplaceRenderArtifactPaths(marketplaceDir).filter((path) => path !== marketplaceDir && existsSync(path))).toEqual([]);
  });
});
