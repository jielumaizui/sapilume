import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LaunchctlFailed,
  MacosCoreLauncher,
  ProcessLaunchctlRunner,
  type CoreLaunchDescriptor,
  type LaunchctlRunner,
} from './macos-launcher.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const loadedTestLabels: string[] = [];

beforeEach(async () => {
  // Sweep any leftover test labels from a previously crashed run.
  const runner = new ProcessLaunchctlRunner(5000);
  const uid = process.getuid?.() ?? 501;
  const print = await runner.run(['print', `gui/${uid}`]).catch(() => '');
  for (const match of print.matchAll(/com\.sapilume\.core\.test\.[a-z0-9]+/g)) {
    await runner.run(['bootout', `gui/${uid}/${match[0]}`]).catch(() => undefined);
  }
});

afterEach(async () => {
  // Defensive: no test label may stay loaded, whatever the test did.
  const runner = new ProcessLaunchctlRunner(5000);
  while (loadedTestLabels.length > 0) {
    const label = loadedTestLabels.pop() as string;
    await runner
      .run(['bootout', `gui/${process.getuid?.() ?? 501}/${label}`])
      .catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sapilume-launcher-'));
  tempDirs.push(dir);
  return dir;
}

function makeDescriptor(dir: string, scriptPath: string): CoreLaunchDescriptor {
  return {
    programArguments: [process.execPath, scriptPath, '--serve-flag'],
    environment: { SAPILUME_NO_AUTO_OPEN: '1', SAPILUME_DATA_DIR: dir },
    stdoutPath: join(dir, 'logs', 'core.stdout.log'),
    stderrPath: join(dir, 'logs', 'core.stderr.log'),
  };
}

class FakeRunner implements LaunchctlRunner {
  calls: string[][] = [];
  loaded = false;
  failOn: string | null = null;
  printOutput = 'gui/501/com.example = {}';

  run(args: string[]): Promise<string> {
    this.calls.push(args);
    if (this.failOn !== null && args[0] === this.failOn) {
      return Promise.reject(new LaunchctlFailed(args, 'simulated failure'));
    }
    if (args[0] === 'print') {
      return this.loaded
        ? Promise.resolve(this.printOutput)
        : Promise.reject(new LaunchctlFailed(args, 'Could not find service "x"'));
    }
    if (args[0] === 'bootstrap') {
      this.loaded = true;
    }
    if (args[0] === 'bootout') {
      this.loaded = false;
    }
    return Promise.resolve('');
  }
}

describe('MacosCoreLauncher plist rendering', () => {
  it('renders label, absolute program arguments, environment and log paths', () => {
    const dir = makeDir();
    const runner = new FakeRunner();
    const launcher = new MacosCoreLauncher(
      { plistPath: join(dir, 'Library', 'LaunchAgents', 'com.sapilume.core.plist'), label: 'com.sapilume.core' },
      runner,
    );
    const plist = launcher.renderPlist(makeDescriptor(dir, '/opt/sapilume/core/dist/main.js'));
    expect(plist).toContain('<string>com.sapilume.core</string>');
    expect(plist).toContain(`<string>${process.execPath}</string>`);
    expect(plist).toContain('<string>/opt/sapilume/core/dist/main.js</string>');
    expect(plist).toContain('<key>SAPILUME_DATA_DIR</key>');
    expect(plist).toContain(`<string>${dir}</string>`);
    expect(plist).toContain('<key>KeepAlive</key>');
    expect(plist).toContain('<key>RunAtLoad</key>');
    expect(plist).toContain(join(dir, 'logs', 'core.stdout.log'));
  });

  it('escapes XML-sensitive characters in paths', () => {
    const dir = makeDir();
    const launcher = new MacosCoreLauncher(
      { plistPath: join(dir, 'x.plist'), label: 'com.sapilume.core' },
      new FakeRunner(),
    );
    const plist = launcher.renderPlist({
      programArguments: ['/odd & <path>/node'],
      environment: { ODD: 'a<b"&c' },
      stdoutPath: '/tmp/out',
      stderrPath: '/tmp/err',
    });
    expect(plist).toContain('/odd &amp; &lt;path&gt;/node');
    expect(plist).toContain('a&lt;b&quot;&amp;c');
  });

  it('renders a valid plist with an empty environment (the production shape)', () => {
    const dir = makeDir();
    const launcher = new MacosCoreLauncher(
      { plistPath: join(dir, 'x.plist'), label: 'com.sapilume.core' },
      new FakeRunner(),
    );
    const plist = launcher.renderPlist({
      programArguments: [process.execPath, '/core/main.js', 'serve'],
      environment: {},
      stdoutPath: '/tmp/out',
      stderrPath: '/tmp/err',
    });
    expect(plist).toContain('<key>EnvironmentVariables</key>');
    expect(plist).toContain('<dict>');
    expect(plist).not.toContain('undefined');
  });
});

describe('MacosCoreLauncher operations (fake launchctl)', () => {
  it('install writes the plist, replaces a prior load and bootstraps', async () => {
    const dir = makeDir();
    const plistPath = join(dir, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
    const runner = new FakeRunner();
    runner.loaded = true; // a previous install is already loaded
    const launcher = new MacosCoreLauncher({ plistPath, label: 'com.sapilume.core' }, runner);
    await launcher.install(makeDescriptor(dir, '/core/main.js'));
    expect(readFileSync(plistPath, 'utf8')).toContain('com.sapilume.core');
    const operations = runner.calls.map((args) => args[0]);
    expect(operations).toEqual(['print', 'bootout', 'bootstrap']);
  });

  it('uninstall bootouts only when loaded and always removes the plist', async () => {
    const dir = makeDir();
    const plistPath = join(dir, 'com.sapilume.core.plist');
    const runner = new FakeRunner();
    const launcher = new MacosCoreLauncher({ plistPath, label: 'com.sapilume.core' }, runner);
    await launcher.install(makeDescriptor(dir, '/core/main.js'));
    await launcher.uninstall();
    expect(runner.calls.map((args) => args[0])).toContain('bootout');
    expect(readFileSyncOrNull(plistPath)).toBeNull();

    // Second uninstall: nothing loaded, no plist — a no-op, not an error.
    runner.calls = [];
    runner.loaded = false;
    await launcher.uninstall();
    expect(runner.calls.map((args) => args[0])).toEqual(['print']);
  });

  it('maps a non-"not found" print failure to a typed launchctl error', async () => {
    const dir = makeDir();
    const runner = new FakeRunner();
    runner.failOn = 'print';
    const launcher = new MacosCoreLauncher(
      { plistPath: join(dir, 'x.plist'), label: 'com.sapilume.core' },
      runner,
    );
    await expect(launcher.isLoaded()).rejects.toThrow(LaunchctlFailed);
  });

  it('reports the running pid and null when not loaded', async () => {
    const dir = makeDir();
    const runner = new FakeRunner();
    runner.printOutput = 'gui/501/com.sapilume.core = {\n\tpid = 4242\n}';
    const launcher = new MacosCoreLauncher(
      { plistPath: join(dir, 'x.plist'), label: 'com.sapilume.core' },
      runner,
    );
    runner.loaded = true;
    await expect(launcher.loadedPid()).resolves.toBe(4242);
    runner.loaded = false;
    await expect(launcher.loadedPid()).resolves.toBeNull();
  });

  it('writes the plist with owner-only permissions', async () => {
    const dir = makeDir();
    const plistPath = join(dir, 'Library', 'LaunchAgents', 'com.sapilume.core.plist');
    const launcher = new MacosCoreLauncher({ plistPath, label: 'com.sapilume.core' }, new FakeRunner());
    await launcher.install(makeDescriptor(dir, '/core/main.js'));
    expect(statSync(plistPath).mode & 0o777).toBe(0o600);
  });
});

function readFileSyncOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error('condition not met within timeout');
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
}

function pidOf(printOutput: string): number | null {
  const match = /pid = (\d+)/.exec(printOutput);
  return match?.[1] === undefined ? null : Number(match[1]);
}

// Real launchd in the current user's gui domain with a unique test label and
// a harmless stub program: proves the plist, bootstrap, KeepAlive respawn and
// bootout semantics without touching the production label.
describe('MacosCoreLauncher (real launchd, test label)', () => {
  it('loads, respawns after a kill and leaves no process after uninstall', async () => {
    const dir = makeDir();
    const label = `com.sapilume.core.test.${Date.now().toString(36)}`;
    loadedTestLabels.push(label);
    const stub = join(dir, 'stub.js');
    writeFileSync(stub, "console.log('stub alive');\nsetInterval(() => {}, 1000);\n");
    // launchd creates the log files but not their parent directory.
    mkdirSync(join(dir, 'logs'), { recursive: true });
    const launcher = new MacosCoreLauncher(
      { plistPath: join(dir, 'Library', 'LaunchAgents', `${label}.plist`), label },
      new ProcessLaunchctlRunner(10_000),
    );

    await launcher.install(makeDescriptor(dir, stub));
    expect(await launcher.isLoaded()).toBe(true);

    const runner = new ProcessLaunchctlRunner(10_000);
    const uid = process.getuid?.() ?? 501;
    const print = () => runner.run(['print', `gui/${uid}/${label}`]);
    let firstPid: number | undefined;
    await waitFor(async () => {
      firstPid = pidOf(await print()) ?? undefined;
      return firstPid !== undefined;
    }, 10_000);
    await waitFor(
      () => readFileSyncOrNull(join(dir, 'logs', 'core.stdout.log'))?.includes('stub alive') ?? false,
      10_000,
    );

    // KeepAlive: killing the stub makes launchd respawn a fresh process.
    process.kill(firstPid as number, 'SIGTERM');
    let secondPid: number | undefined;
    await waitFor(async () => {
      secondPid = pidOf(await print()) ?? undefined;
      return secondPid !== undefined && secondPid !== firstPid;
    }, 15_000);

    await launcher.uninstall();
    loadedTestLabels.pop(); // uninstall succeeded; no defensive cleanup needed
    // launchd state settles asynchronously after bootout.
    await waitFor(() => launcher.isLoaded().then((loaded) => !loaded), 10_000);
    expect(readFileSyncOrNull(launcher.plistPath)).toBeNull();
    // No residual process: both pids are gone.
    await waitFor(async () => {
      try {
        process.kill(secondPid as number, 0);
        return false;
      } catch {
        return true;
      }
    }, 10_000);
    await expect(execFileAsync('pgrep', ['-f', stub]).catch(() => null)).resolves.toBeNull();
  }, 60_000);
});
