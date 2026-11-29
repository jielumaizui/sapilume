import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { resolveInstallLayout, stableCoreServiceDescriptor } from './install-layout.js';
import { installationLifecycleStoreCodec } from './installation-lifecycle-store.js';
import type { InstallationResetPlan } from './installation-reset-contract.js';

type ExternalRegistration = 'codex-marketplace' | 'codex-plugin' | 'openclaw-plugin-registration';

const child = fileURLToPath(new URL('../test-support/installation-reset-crash-child.mjs', import.meta.url));

function withInstallation(
  test: (dataDir: string, run: (...args: string[]) => ReturnType<typeof runChild>, bytes: string) => void,
  nativeFixture: boolean | 'SERVICE_ONLY' | ExternalRegistration = false,
): void {
  const temporary = realpathSync.native(mkdtempSync(join(tmpdir(), 'sapilume-reset-crash-')));
  try {
    const dataDir = join(temporary, 'installation');
    const control = join(dataDir, 'control');
    mkdirSync(control, { recursive: true, mode: 0o700 });
    let payload = lifecyclePayloadFixture(dataDir, nativeFixture ? 'ACTIVE' : 'RETAINED', {
      platform: 'darwin',
      arch: process.arch === 'x64' ? 'x64' : 'arm64',
    });
    const runtime = payload.launcherControl.stableRuntime;
    const registrationKind = typeof nativeFixture === 'string' && nativeFixture !== 'SERVICE_ONLY' ? nativeFixture : 'codex-plugin';
    if (nativeFixture) {
      if (nativeFixture !== 'SERVICE_ONLY') {
        const objectRef = join(temporary, 'synthetic-registration');
        payload.coordinatorPayload.externalEffects.push({
          kind: registrationKind,
          objectRef,
          definitionDigest: `sha256:${createHash('sha256').update('synthetic registration').digest('hex')}`,
        });
        payload.coordinatorPayload.credentialRefs.push({ service: 'synthetic-reset', account: 'synthetic-account' });
        writeFileSync(objectRef, 'synthetic registration', { mode: 0o600 });
        writeFileSync(join(temporary, 'synthetic-credential'), 'synthetic only', { mode: 0o600 });
      }
      const layout = resolveInstallLayout({ HOME: join(temporary, 'home') }, dataDir);
      const definition = JSON.stringify(stableCoreServiceDescriptor(layout));
      payload = {
        ...payload,
        coordinatorPayload: {
          ...payload.coordinatorPayload,
          serviceRef: {
            serviceKind: 'macos-launch-agent',
            serviceId: layout.coreServiceId,
            definitionPath: layout.coreServiceDefinitionPath,
            definitionDigest: createHash('sha256').update(definition).digest('hex'),
          },
        },
      };
      writeFileSync(join(temporary, 'synthetic-service.json'), JSON.stringify({ definition, loaded: true }), { mode: 0o600 });
    }
    const bytes = installationLifecycleStoreCodec.encode({
      ...payload,
      launcherControl: {
        ...payload.launcherControl,
        stableRuntime: { ...runtime, root: join(control, 'runtime', `node-${runtime.nodeVersion}-${runtime.platform}-${runtime.arch}`) },
      },
    });
    writeFileSync(join(control, 'installation-lifecycle.json'), bytes, { mode: 0o600 });
    test(dataDir, (...args) => runChild(temporary, dataDir, args, registrationKind), bytes);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function runChild(temporary: string, dataDir: string, args: string[], registrationKind: ExternalRegistration) {
  return spawnSync(process.execPath, [child, dataDir, ...args], {
    encoding: 'utf8',
    timeout: 8_000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024,
    env: { HOME: join(temporary, 'home'), TMPDIR: temporary, SAPILUME_TEST_RESET_REGISTRATION_KIND: registrationKind },
  });
}

it.runIf(process.platform === 'darwin').each(['SAME_BYTES', 'FIFO'])('refuses a %s replacement of the newly persisted reset plan', (kind) => {
  withInstallation((dataDir, run, bytes) => {
    const result = run(`PLAN_REPLACED_${kind}`);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('PLAN_REPLACEMENT_PRESERVED');
    expect(readFileSync(join(dataDir, 'control', 'installation-lifecycle.json'), 'utf8')).toBe(bytes);
  });
});

it.runIf(process.platform === 'darwin')('rejects a FIFO replacing an enumerated regular file without waiting for a writer', () => {
  withInstallation((dataDir, run) => {
    const result = run('FIFO_REPLACEMENT');
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('FIFO_REJECTED');
    expect(readdirSync(dataDir).sort()).toEqual(['control', 'swap-target']);
  });
});

it.runIf(process.platform === 'darwin').each(['codex-plugin', 'codex-marketplace', 'openclaw-plugin-registration'] as const)(
  'refuses to plan or resume a by-name reset of %s without the native instance',
  (kind) => {
    withInstallation((dataDir, run, bytes) => {
      const registration = join(dirname(dataDir), 'synthetic-registration');
      const original = statSync(registration, { bigint: true });
      const service = join(dirname(dataDir), 'synthetic-service.json');
      const serviceBefore = readFileSync(service);
      const rejected = run('UNBOUND_REGISTRATION');
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain(`${kind} requires native instance retirement and operation result lookup`);
      expect(readFileSync(join(dataDir, 'control', 'installation-lifecycle.json'), 'utf8')).toBe(bytes);
      expect(readFileSync(service)).toEqual(serviceBefore);
      expect(statSync(registration, { bigint: true }).ino).toBe(original.ino);

      const interrupted = run('UNBOUND_PROGRESS');
      expect(interrupted.signal, interrupted.stderr).toBe('SIGKILL');
      const plan: InstallationResetPlan = JSON.parse(interrupted.stdout);
      const replacement = join(dirname(dataDir), 'replacement-registration');
      writeFileSync(replacement, 'replacement registration');
      const newInode = statSync(replacement, { bigint: true }).ino;
      expect(newInode).not.toBe(original.ino);
      renameSync(replacement, registration);
      const resumed = run('REFUSE_UNBOUND_RESUME', plan.planDigest);
      expect(resumed.status).toBe(1);
      expect(resumed.stderr).toContain(`reset plan did not bind the original ${kind} registration`);
      expect(statSync(registration, { bigint: true }).ino).toBe(newInode);
      expect(readFileSync(registration, 'utf8')).toBe('replacement registration');
    }, kind);
  },
);

it.runIf(process.platform === 'darwin').each(['PLAN_WRITTEN', 'OLD_ROOT_MOVED', 'FRESH_ROOT_PUBLISHED'])(
  'finishes the filesystem-only reset in fresh processes after SIGKILL at %s',
  { timeout: 30_000 },
  (cut) => {
    withInstallation((dataDir, run, bytes) => {
      const source = statSync(dataDir, { bigint: true });
      const interrupted = run(cut);
      expect(interrupted.error).toBeUndefined();
      expect(interrupted.signal, interrupted.stderr).toBe('SIGKILL');
      const plan: InstallationResetPlan = JSON.parse(interrupted.stdout);
      expect(plan.rootIdentity).toEqual({ dev: String(source.dev), ino: String(source.ino) });
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = run('resume', plan.planDigest);
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ dataDir, recoveryDirectory: plan.recoveryDirectory, state: 'READY_FOR_FRESH_INSTALL' });
        expect(readdirSync(dataDir)).toEqual([]);
        const archived = join(plan.recoveryDirectory, 'installation-root');
        expect(statSync(archived, { bigint: true })).toMatchObject({ dev: source.dev, ino: source.ino });
        expect(readFileSync(join(archived, 'control', 'installation-lifecycle.json'))).toEqual(Buffer.from(bytes));
      }
    });
  },
);

it
  .runIf(process.platform === 'darwin')
  .each([
    'SERVICE_UNLOADED',
    'PLAN_WRITTEN',
    'OLD_ROOT_MOVED',
    'FRESH_ROOT_PUBLISHED',
    'EFFECT_INTENT',
    'EFFECT_REMOVED',
    'EFFECT_DONE',
    'SERVICE_REMOVED',
    'CREDENTIAL_INTENT',
    'CREDENTIAL_REMOVED',
    'COMPLETE',
  ])('resumes or refuses unconfirmed native cleanup in a fresh process after SIGKILL at %s', { timeout: 30_000 }, (cut) => {
  withInstallation((dataDir, run, bytes) => {
    const interrupted = run(cut);
    expect(interrupted.error).toBeUndefined();
    expect(interrupted.signal, interrupted.stderr).toBe('SIGKILL');
    const plan: InstallationResetPlan = JSON.parse(interrupted.stdout);
    const unconfirmed = ['EFFECT_INTENT', 'EFFECT_REMOVED', 'SERVICE_REMOVED', 'CREDENTIAL_INTENT', 'CREDENTIAL_REMOVED'].includes(cut);
    const progressPath = join(plan.recoveryDirectory, 'reset-progress.json');
    const progressBefore = unconfirmed ? readFileSync(progressPath, 'utf8') : null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const resumed = run('resume', plan.planDigest);
      if (unconfirmed) {
        expect(resumed.status).not.toBe(0);
        expect(resumed.stderr).toContain('native mutation retirement is unconfirmed');
        expect(readFileSync(progressPath, 'utf8')).toBe(progressBefore);
        expect(readdirSync(dataDir)).toEqual([]);
        continue;
      }
      expect(resumed.status, resumed.stderr).toBe(0);
      expect(JSON.parse(resumed.stdout).state).toBe('READY_FOR_FRESH_INSTALL');
      expect(readdirSync(dataDir)).toEqual([]);
      expect(readFileSync(join(plan.recoveryDirectory, 'installation-root', 'control', 'installation-lifecycle.json'), 'utf8')).toBe(bytes);
      expect(JSON.parse(readFileSync(join(plan.recoveryDirectory, 'reset-progress.json'), 'utf8'))).toMatchObject({
        complete: true,
        pending: null,
        effectsRemoved: 1,
        credentialsRemoved: 1,
      });
    }
  }, true);
});

it.runIf(process.platform === 'darwin')('completes an absent-service reset without publishing a native mutation intent', () => {
  withInstallation((dataDir, run, bytes) => {
    // Kill at every service intent: a filesystem-only reset must never reach
    // this native-operation cut, because it has no service operation to retire.
    const result = run('NO_SERVICE_MUTATION');
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const plan: InstallationResetPlan = JSON.parse(result.stdout);
    expect(JSON.parse(readFileSync(join(plan.recoveryDirectory, 'reset-progress.json'), 'utf8'))).toMatchObject({
      complete: true,
      pending: null,
      serviceRemoved: true,
    });
    expect(readFileSync(join(plan.recoveryDirectory, 'installation-root', 'control', 'installation-lifecycle.json'), 'utf8')).toBe(bytes);
    const resumed = run('resume', plan.planDigest);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ dataDir, state: 'READY_FOR_FRESH_INSTALL' });
  });
});

it.runIf(process.platform === 'darwin')('refuses new native writes when a dead parent left an unconfirmed mutation intent', { timeout: 30_000 }, () => {
  withInstallation((dataDir, run) => {
    const interrupted = run('EFFECT_INTENT');
    expect(interrupted.signal).toBe('SIGKILL');
    const plan: InstallationResetPlan = JSON.parse(interrupted.stdout);
    const progressPath = join(plan.recoveryDirectory, 'reset-progress.json');
    const progressBefore = readFileSync(progressPath, 'utf8');
    const resumed = run('resume', plan.planDigest);
    expect(resumed.status).not.toBe(0);
    expect(resumed.stderr).toContain('native mutation retirement is unconfirmed');
    expect(readFileSync(progressPath, 'utf8')).toBe(progressBefore);
    expect(readdirSync(dataDir)).toEqual([]);
  }, true);
});

it.runIf(process.platform === 'darwin')('does not roll back an unconfirmed service-only mutation from a dead parent', { timeout: 30_000 }, () => {
  withInstallation((dataDir, run) => {
    const interrupted = run('SERVICE_REMOVED');
    expect(interrupted.signal).toBe('SIGKILL');
    const plan: InstallationResetPlan = JSON.parse(interrupted.stdout);
    const progressPath = join(plan.recoveryDirectory, 'reset-progress.json');
    const before = readFileSync(progressPath, 'utf8');
    expect(JSON.parse(before)).toMatchObject({ forwardOnly: false, pending: { kind: 'SERVICE' } });
    const resumed = run('resume', plan.planDigest);
    expect(resumed.status).not.toBe(0);
    expect(resumed.stderr).toContain('native mutation retirement is unconfirmed');
    expect(readFileSync(progressPath, 'utf8')).toBe(before);
    expect(readdirSync(dataDir)).toEqual([]);
  }, 'SERVICE_ONLY');
});

it.runIf(process.platform === 'darwin')('finishes an absent-credential reset without exposing a native intent crash window', () => {
  withInstallation((dataDir, run) => {
    const completed = run('NO_CREDENTIAL_MUTATION');
    expect(completed.error).toBeUndefined();
    expect(completed.status, completed.stderr).toBe(0);
    const plan: InstallationResetPlan = JSON.parse(completed.stdout);
    expect(JSON.parse(readFileSync(join(plan.recoveryDirectory, 'reset-progress.json'), 'utf8'))).toMatchObject({
      complete: true,
      pending: null,
      credentialsRemoved: 1,
    });
    expect(readdirSync(dataDir)).toEqual([]);
  }, true);
});

it.runIf(process.platform === 'darwin').each(['EFFECT', 'SERVICE', 'CREDENTIAL'] as const)(
  'preserves a replacement after the %s result is published and the executor dies',
  (kind) => {
    withInstallation((dataDir, run) => {
      const directory = dirname(dataDir);
      const path = join(directory, { EFFECT: 'synthetic-registration', SERVICE: 'synthetic-service.json', CREDENTIAL: 'synthetic-credential' }[kind]);
      const before = readFileSync(path, 'utf8');
      const replacement = kind === 'SERVICE' ? JSON.stringify({ definition: JSON.parse(before).definition, loaded: false }) : before;
      const cut = run(kind + '_RESULT_PUBLISHED');
      expect(cut.signal, cut.stderr).toBe('SIGKILL');
      const plan: InstallationResetPlan = JSON.parse(cut.stdout);
      writeFileSync(path, replacement, { mode: 0o600 });
      for (let attempt = 0; attempt < 2; attempt++) {
        const resumed = run('resume', plan.planDigest);
        expect(readFileSync(path, 'utf8')).toBe(replacement);
        if (kind === 'CREDENTIAL') expect(resumed.status, resumed.stderr).toBe(0);
        else {
          expect(resumed.status).not.toBe(0);
          expect(resumed.stderr).toMatch(/reappeared/u);
        }
      }
      const completed = { EFFECT: { effectsRemoved: 1 }, SERVICE: { serviceRemoved: true }, CREDENTIAL: { credentialsRemoved: 1 } }[kind];
      expect(JSON.parse(readFileSync(join(plan.recoveryDirectory, 'reset-progress.json'), 'utf8'))).toMatchObject({ ...completed, pending: null });
    }, true);
  },
);

it.runIf(process.platform === 'darwin')('preserves a credential in a second store after an uncertain delete', () => {
  withInstallation((dataDir, run) => {
    const first = run('CREDENTIAL_POSTCHECK_FAILED');
    expect(first.status).toBe(1);
    const plan: InstallationResetPlan = JSON.parse(first.stdout);
    const replacement = join(dirname(dataDir), 'second-store-credential');
    expect(readdirSync(dirname(dataDir))).not.toContain('synthetic-credential');
    expect(readFileSync(replacement, 'utf8')).toBe('same account in another fixture store');
    const progressPath = join(plan.recoveryDirectory, 'reset-progress.json');
    const before = readFileSync(progressPath, 'utf8');
    for (let attempt = 0; attempt < 2; attempt++) {
      const retry = run('resume', plan.planDigest);
      expect(readFileSync(replacement, 'utf8')).toBe('same account in another fixture store');
      expect(retry.status).toBe(1);
      expect(retry.stderr).toContain('native mutation retirement is unconfirmed');
      expect(readFileSync(progressPath, 'utf8')).toBe(before);
    }
    expect(JSON.parse(before)).toMatchObject({ pending: { kind: 'CREDENTIAL', index: 0 }, credentialsRemoved: 0, complete: false });
  }, true);
});

it.runIf(process.platform === 'darwin').each([
  ['codex-marketplace', 'UNCONFIRMED'],
  ['codex-marketplace', 'SETTLED'],
  ['codex-marketplace', 'RECREATED'],
  ['codex-marketplace', 'FAILED_AFTER_REMOVE'],
  ['codex-plugin', 'SETTLED'],
  ['codex-plugin', 'RECREATED'],
  ['openclaw-plugin-registration', 'SETTLED'],
  ['openclaw-plugin-registration', 'RECREATED'],
] as const)('reenters %s cleanup with %s state and an unpublished completion cursor', (kind, state) => {
  withInstallation((_dataDir, run) => {
    const failedAfterRemove = state === 'FAILED_AFTER_REMOVE';
    const cut = failedAfterRemove ? 'EFFECT_BEFORE_SETTLEMENT_ERROR' : state === 'UNCONFIRMED' ? 'EFFECT_REMOVED' : 'EFFECT_SETTLED';
    const interrupted = run(cut);
    if (failedAfterRemove) {
      expect(interrupted.status).toBe(1);
      expect(interrupted.stderr).toContain('registration removal failed before publishing settlement');
    } else expect(interrupted.signal, interrupted.stderr).toBe('SIGKILL');
    const plan: InstallationResetPlan = JSON.parse(interrupted.stdout);
    const effect = plan.externalEffects[0]!;
    const progressPath = join(plan.recoveryDirectory, 'reset-progress.json');
    const before = readFileSync(progressPath, 'utf8');
    expect(JSON.parse(before)).toMatchObject({
      pending: { kind: state === 'UNCONFIRMED' || failedAfterRemove ? 'EFFECT' : 'EFFECT_SETTLED', index: 0 },
      effectsRemoved: 0,
      complete: false,
    });
    const replacement = 'synthetic registration';
    const sameNameReplacement = state === 'RECREATED' || failedAfterRemove;
    if (sameNameReplacement) writeFileSync(effect.objectRef, replacement, { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; attempt < 2; attempt++) {
      const resumed = run('resume', plan.planDigest);
      if (state === 'SETTLED') {
        expect(resumed.status, resumed.stderr).toBe(0);
        expect(JSON.parse(resumed.stdout).state).toBe('READY_FOR_FRESH_INSTALL');
        expect(JSON.parse(readFileSync(progressPath, 'utf8'))).toMatchObject({ pending: null, effectsRemoved: 1, complete: true });
      } else {
        expect(resumed.status).toBe(1);
        expect(resumed.stderr).toContain(state === 'RECREATED' ? 'settled native registration reappeared' : 'native mutation retirement is unconfirmed');
        expect(readFileSync(progressPath, 'utf8')).toBe(before);
      }
      if (sameNameReplacement) expect(readFileSync(effect.objectRef, 'utf8')).toBe(replacement);
    }
  }, kind);
});

it.runIf(process.platform === 'darwin')('resumes after the execution process dies during the read-only credential absence check', () => {
  withInstallation((dataDir, run) => {
    const interrupted = run('CREDENTIAL_ABSENCE_OBSERVED');
    expect(interrupted.signal, interrupted.stderr).toBe('SIGKILL');
    const plan: InstallationResetPlan = JSON.parse(interrupted.stdout);
    expect(JSON.parse(readFileSync(join(plan.recoveryDirectory, 'reset-progress.json'), 'utf8'))).toMatchObject({ pending: null, credentialsRemoved: 0 });
    const resumed = run('resume', plan.planDigest);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ dataDir, state: 'READY_FOR_FRESH_INSTALL' });
    expect(JSON.parse(readFileSync(join(plan.recoveryDirectory, 'reset-progress.json'), 'utf8'))).toMatchObject({
      complete: true,
      pending: null,
      credentialsRemoved: 1,
    });
  }, true);
});
