import { execFile } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MacosCoreService,
  ProcessLaunchctlRunner,
} from '@sapilume/agent-connector-bridge/macos-core-service';
import type { CoreLaunchDescriptor } from './platform-adapter.js';
import {
  MacosSecureCredentialStore,
  ProcessSecurityCommandRunner,
} from './macos-platform.js';

const execFileAsync = promisify(execFile);
const allowed = process.env['SAPILUME_MACOS_REAL_TESTS'] === '1';
const uid = process.getuid?.() ?? 501;

if (!allowed) {
  throw new Error(
    'real macOS integration tests must be launched through `pnpm test:macos-real` with explicit authorization',
  );
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined) {
    throw new Error(`missing real macOS integration environment: ${name}`);
  }
  return value;
}

const tempRoot = requiredEnvironment('SAPILUME_MACOS_REAL_TEMP_ROOT');
const keychainPath = requiredEnvironment('SAPILUME_MACOS_REAL_KEYCHAIN');
const launcherLabel = requiredEnvironment('SAPILUME_MACOS_REAL_LAUNCHD_LABEL');

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

async function waitFor(
  condition: () => Promise<boolean> | boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error('condition not met within timeout');
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
}

function pidOf(printOutput: string): number | null {
  const match = /pid = (\d+)/.exec(printOutput);
  return match?.[1] === undefined ? null : Number(match[1]);
}

describe.skipIf(process.platform !== 'darwin')(
  'macOS SecureCredentialStore (dedicated temporary Keychain)',
  () => {
    const password = `sapilume-test-${process.pid}`;
    const store = new MacosSecureCredentialStore(
      new ProcessSecurityCommandRunner(keychainPath),
    );

    beforeAll(async () => {
      mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
      await execFileAsync('/usr/bin/security', [
        'create-keychain',
        '-p',
        password,
        keychainPath,
      ]);
      await execFileAsync('/usr/bin/security', [
        'set-keychain-settings',
        '-lut',
        '300',
        keychainPath,
      ]);
      await execFileAsync('/usr/bin/security', [
        'unlock-keychain',
        '-p',
        password,
        keychainPath,
      ]);
    });

    afterAll(async () => {
      await execFileAsync('/usr/bin/security', ['delete-keychain', keychainPath]).catch(
        () => undefined,
      );
    });

    it('creates, reads back and deletes a credential without using the login Keychain', async () => {
      const service = `com.sapilume.test.${process.pid}`;
      const secret = `roundtrip-${Date.now()}-${'x'.repeat(24)}`;
      try {
        await store.create(service, 'acceptance', secret);
        await expect(store.read(service, 'acceptance')).resolves.toBe(secret);
        await expect(store.create(service, 'acceptance', secret)).rejects.toMatchObject({
          code: 'SECURE_CREDENTIAL_ALREADY_EXISTS',
        });
      } finally {
        await store.delete(service, 'acceptance');
      }
      await expect(store.read(service, 'acceptance')).resolves.toBeNull();
    });
  },
);

describe.skipIf(process.platform !== 'darwin')(
  'MacosCoreService (explicit real launchd test label)',
  () => {
    const runner = new ProcessLaunchctlRunner(10_000);
    const plistPath = join(tempRoot, 'Library', 'LaunchAgents', `${launcherLabel}.plist`);
    const launcher = new MacosCoreService({ definitionPath: plistPath, serviceId: launcherLabel }, runner, uid);
    const stub = join(tempRoot, 'stub.js');

    function descriptor(): CoreLaunchDescriptor {
      return {
        programArguments: [process.execPath, stub, '--serve-flag'],
        environment: {
          SAPILUME_NO_AUTO_OPEN: '1',
          SAPILUME_DATA_DIR: tempRoot,
        },
        stdoutPath: join(tempRoot, 'logs', 'core.stdout.log'),
        stderrPath: join(tempRoot, 'logs', 'core.stderr.log'),
      };
    }

    beforeAll(() => {
      mkdirSync(join(tempRoot, 'logs'), { recursive: true, mode: 0o700 });
      writeFileSync(stub, "console.log('stub alive');\nsetInterval(() => {}, 1000);\n");
    });

    afterAll(async () => {
      await runner
        .run(['bootout', `gui/${uid}/${launcherLabel}`])
        .catch(() => undefined);
      rmSync(plistPath, { force: true });
    });

    it('loads, respawns after a kill and leaves no process after uninstall', async () => {
      await launcher.install(descriptor());
      expect(await launcher.isLoaded()).toBe(true);

      const print = () => runner.run(['print', `gui/${uid}/${launcherLabel}`]);
      let firstPid: number | undefined;
      await waitFor(async () => {
        firstPid = pidOf(await print()) ?? undefined;
        return firstPid !== undefined;
      }, 10_000);
      await waitFor(
        () => readFileOrNull(join(tempRoot, 'logs', 'core.stdout.log'))?.includes('stub alive') ?? false,
        10_000,
      );

      process.kill(firstPid as number, 'SIGTERM');
      let secondPid: number | undefined;
      await waitFor(async () => {
        secondPid = pidOf(await print()) ?? undefined;
        return secondPid !== undefined && secondPid !== firstPid;
      }, 15_000);

      await launcher.uninstall(descriptor());
      await waitFor(() => launcher.isLoaded().then((loaded) => !loaded), 10_000);
      expect(readFileOrNull(plistPath)).toBeNull();
      await waitFor(() => {
        try {
          process.kill(secondPid as number, 0);
          return false;
        } catch {
          return true;
        }
      }, 10_000);
      await expect(execFileAsync('pgrep', ['-f', stub]).catch(() => null)).resolves.toBeNull();
    }, 60_000);
  },
);
