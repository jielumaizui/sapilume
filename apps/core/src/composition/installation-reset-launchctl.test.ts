import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MacosCoreService, ProcessLaunchctlRunner } from '@sapilume/agent-connector-bridge/macos-core-service';
import { afterEach, expect, it, vi } from 'vitest';
import { completeResetMutation } from './installation-reset-native-action.js';
import { InstallationResetProgress } from './installation-reset-progress.js';
import { lifecycleMutationSettlement } from './lifecycle-external-effects.js';

const child = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), execFile: child.execFile }));
const directories: string[] = [];
afterEach(() => {
  child.execFile.mockReset();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

it.each([
  { killed: true, signal: 'SIGTERM', code: null },
  { killed: false, signal: 'SIGKILL', code: null },
  { killed: false, signal: null, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
])('retains durable SERVICE intent when launchctl ends without a native result: %j', async (status) => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-reset-launchctl-'));
  directories.push(directory);
  const definitionPath = join(directory, 'service.plist');
  const service = new MacosCoreService({ definitionPath, serviceId: 'com.sapilume.synthetic' }, new ProcessLaunchctlRunner(10), 777);
  const descriptor = { programArguments: ['synthetic'], environment: {}, stdoutPath: join(directory, 'stdout'), stderrPath: join(directory, 'stderr') };
  const definition = service.renderDefinition(descriptor);
  writeFileSync(definitionPath, definition);
  const planDigest = `sha256:${'a'.repeat(64)}`;
  const progress = new InstallationResetProgress(
    directory,
    {
      schema: 'INSTALLATION_RESET_PROGRESS_V1',
      planDigest,
      publishedRoot: { dev: '1', ino: '2' },
      forwardOnly: true,
      effectsRemoved: 0,
      serviceRemoved: false,
      credentialsRemoved: 0,
      pending: { kind: 'SERVICE' },
      complete: false,
    },
    0,
    0,
    true,
  );
  const nativeFailure = Object.assign(new Error('synthetic launchctl interruption'), status);
  child.execFile.mockImplementation((_file, args, _options, callback) => {
    if (args[0] === 'print') callback(null, 'state = running', '');
    else callback(nativeFailure, '', 'native reply incomplete');
  });
  const failure = await completeResetMutation(progress, () => service.uninstall(descriptor)).catch((error: unknown) => error);
  expect(progress.value.pending).toEqual({ kind: 'SERVICE' });
  const retirement = lifecycleMutationSettlement(failure);
  expect(retirement).not.toBeNull();
  await expect(retirement).rejects.toThrow('LAUNCHCTL_NATIVE_MUTATION_RETIREMENT_UNCONFIRMED');
  expect(InstallationResetProgress.read(directory, planDigest, 0, 0).value.pending).toEqual({ kind: 'SERVICE' });
  expect(readFileSync(definitionPath, 'utf8')).toBe(definition);
  expect(child.execFile.mock.calls.map((call) => call[1][0])).toEqual(['print', 'bootout']);
});
