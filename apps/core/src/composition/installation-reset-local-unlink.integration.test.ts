import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import { resolveInstallLayout } from './install-layout.js';
import { installationLifecycleStoreCodec } from './installation-lifecycle-store.js';
import type { InstallationResetPlan } from './installation-reset-contract.js';
import { createProductionLifecycleExternalEffects } from './production-lifecycle-external-effects.js';

const childPath = fileURLToPath(new URL('../test-support/installation-reset-local-unlink-child.mjs', import.meta.url));
const cutSource = fileURLToPath(new URL('../test-support/installation-reset-local-unlink-cut.c', import.meta.url));

const effectKinds = [
  'claude-code-installation-identity',
  'workbuddy-installation-identity',
  'hermes-installation-identity',
  'cline-installation-identity',
  'cline-plugin',
  'cline-session-shutdown-hook',
  'opencode-plugin',
  'opencode-installation-identity',
] as const;
const scenarios = [
  'BEFORE',
  'AFTER',
  'FOREIGN_BEFORE',
  'FOREIGN_AFTER',
  'IDENTICAL_BEFORE',
  'IDENTICAL_AFTER',
  'PARENT_BEFORE',
  'PARENT_AFTER',
  'OLD_INTENT',
  'ERROR_BEFORE',
  'IDENTICAL_ERROR_BEFORE',
] as const;
it.runIf(process.platform === 'darwin').each(effectKinds.flatMap((kind) => scenarios.map((scenario) => [kind, scenario] as const)))(
  'recovers only qualified production unlink operations after interruption: %s %s',
  { timeout: 30_000 },
  async (kind, scenario) => {
    const temporary = realpathSync.native(mkdtempSync(join(tmpdir(), 'sapilume-reset-local-unlink-')));
    const dataDir = join(temporary, 'installation');
    const env = { HOME: join(temporary, 'home'), TMPDIR: temporary };
    let child: ReturnType<typeof spawn> | undefined;
    let closed: Promise<void> | undefined;
    let original: number | undefined;
    try {
      const layout = resolveInstallLayout({ HOME: env.HOME, CLINE_HOME: join(temporary, 'cline') }, dataDir);
      mkdirSync(join(dataDir, 'control'), { recursive: true, mode: 0o700 });
      const payload = lifecyclePayloadFixture(dataDir, 'ACTIVE', { platform: 'darwin', arch: process.arch === 'x64' ? 'x64' : 'arm64' });
      const forbiddenCli = async () => {
        throw new Error('unexpected CLI');
      };
      const registry = createProductionLifecycleExternalEffects({
        layout,
        cliTimeoutMs: 1_000,
        codexRunner: { run: forbiddenCli },
        hermesRunner: { run: forbiddenCli },
      });
      const context = { installationId: payload.launcherControl.installationId };
      const effects = await registry.planSubset([kind], context);
      const target = effects[0]!.objectRef;
      expect(target.startsWith(temporary + '/')).toBe(true);
      await registry.applySubset(effects, context);
      expect(realpathSync.native(target)).toBe(target);
      const originalBytes = readFileSync(target);
      const originalIdentity = statSync(target, { bigint: true });
      original = openSync(target, 'r');
      const runtime = payload.launcherControl.stableRuntime;
      const bytes = installationLifecycleStoreCodec.encode({
        ...payload,
        launcherControl: {
          ...payload.launcherControl,
          stableRuntime: { ...runtime, root: join(dataDir, 'control', 'runtime', `node-${runtime.nodeVersion}-${runtime.platform}-${runtime.arch}`) },
        },
        coordinatorPayload: { ...payload.coordinatorPayload, externalEffects: [...effects] },
      });
      writeFileSync(join(dataDir, 'control', 'installation-lifecycle.json'), bytes, { mode: 0o600 });
      const dylib = join(temporary, 'cut.dylib');
      const compile = spawnSync('/usr/bin/clang', ['-dynamiclib', '-Wall', '-Wextra', '-Werror', cutSource, '-o', dylib], { encoding: 'utf8' });
      expect(compile.status, compile.stderr).toBe(0);
      const unlinkError = scenario.endsWith('ERROR_BEFORE');
      let output = '';
      let errors = '';
      child = spawn(process.execPath, [childPath, dataDir, '', kind], {
        env: {
          ...env,
          DYLD_INSERT_LIBRARIES: dylib,
          SAPILUME_TEST_UNLINK_LEAF: basename(target),
          SAPILUME_TEST_UNLINK_WHEN: unlinkError ? 'ERROR_BEFORE' : scenario.endsWith('AFTER') ? 'AFTER' : 'BEFORE',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      closed = new Promise<void>((resolve) => child!.once('close', () => resolve()));
      child.stdout!.on('data', (bytes) => {
        output += bytes;
      });
      child.stderr!.on('data', (bytes) => {
        errors += bytes;
      });
      if (unlinkError) {
        await closed;
        expect(child.exitCode, errors).not.toBe(0);
        expect(errors).toContain('CONNECTOR_PATH_DELETE_FAILED');
      } else {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`native cut timeout: ${errors}`)), 8_000);
          child!.stderr!.on('data', () => {
            if (errors.includes('RESET_NATIVE_UNLINK_CUT')) {
              clearTimeout(timer);
              resolve();
            }
          });
          child!.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
          child!.once('close', () => {
            clearTimeout(timer);
            reject(new Error(`child closed before native cut: ${errors}`));
          });
        });
      }
      const plan: InstallationResetPlan = JSON.parse(output);
      const progressPath = join(plan.recoveryDirectory, 'reset-progress.json');
      const intent = readFileSync(progressPath, 'utf8');
      const resume = () =>
        spawnSync(process.execPath, [childPath, dataDir, plan.planDigest, kind], { env, encoding: 'utf8', timeout: 8_000, killSignal: 'SIGKILL' });
      if (!unlinkError) {
        const concurrent = resume();
        expect(concurrent.status, concurrent.stderr).not.toBe(0);
        expect(concurrent.stderr).toMatch(/lock|LOCK/u);
        expect(readFileSync(progressPath, 'utf8')).toBe(intent);
        child.kill('SIGKILL');
        await closed;
      }
      expect(existsSync(target)).toBe(!scenario.endsWith('AFTER'));
      if (scenario.startsWith('FOREIGN')) writeFileSync(target, 'foreign replacement', { mode: 0o600 });
      if (scenario.startsWith('IDENTICAL')) {
        if (existsSync(target)) renameSync(target, join(temporary, 'original-attachment'));
        writeFileSync(target, originalBytes, { mode: 0o600 });
        expect(statSync(target, { bigint: true }).ino).not.toBe(originalIdentity.ino);
      }
      if (scenario.startsWith('PARENT')) {
        const parent = dirname(target);
        const retiredParent = join(temporary, 'original-parent');
        expect(realpathSync.native(parent).startsWith(temporary + '/')).toBe(true);
        renameSync(parent, retiredParent);
        mkdirSync(parent, { mode: 0o700 });
        if (scenario === 'PARENT_BEFORE') {
          renameSync(join(retiredParent, basename(target)), target);
          expect(statSync(target, { bigint: true }).ino).toBe(originalIdentity.ino);
        }
      }
      if (scenario === 'OLD_INTENT') {
        const progress = JSON.parse(intent);
        delete progress.pending.retirement;
        writeFileSync(progressPath, canonicalJsonScj1(progress), { mode: 0o600 });
      }
      const beforeResume = readFileSync(progressPath, 'utf8');
      const result = resume();
      if (scenario === 'OLD_INTENT') {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('native mutation retirement is unconfirmed');
        expect(readFileSync(progressPath, 'utf8')).toBe(beforeResume);
        expect(existsSync(target)).toBe(true);
      } else if (scenario.startsWith('FOREIGN')) {
        expect(result.status).not.toBe(0);
        expect(result.stderr).not.toContain('native mutation retirement is unconfirmed');
        expect(readFileSync(target, 'utf8')).toBe('foreign replacement');
        expect(readFileSync(progressPath, 'utf8')).toBe(beforeResume);
      } else if (scenario.startsWith('IDENTICAL') || scenario.startsWith('PARENT')) {
        expect(result.status, result.stdout).not.toBe(0);
        expect(result.stderr).toMatch(/native unlink (target|parent) identity differs/u);
        expect(readFileSync(progressPath, 'utf8')).toBe(beforeResume);
        expect(resume().status).not.toBe(0);
        expect(readFileSync(progressPath, 'utf8')).toBe(beforeResume);
        if (scenario === 'PARENT_AFTER') expect(existsSync(target)).toBe(false);
        else expect(readFileSync(target)).toEqual(originalBytes);
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout).state).toBe('READY_FOR_FRESH_INSTALL');
        expect(existsSync(target)).toBe(false);
        expect(readdirSync(dataDir)).toEqual([]);
        expect(JSON.parse(readFileSync(progressPath, 'utf8'))).toMatchObject({ complete: true, pending: null, effectsRemoved: 1 });
        expect(JSON.parse(intent).pending.retirement).toMatchObject({ kind: 'DARWIN_APFS_UNLINK_V1', path: target });
        expect(resume().status).toBe(0);
      }
      expect(readFileSync(join(plan.recoveryDirectory, 'installation-root', 'control', 'installation-lifecycle.json'), 'utf8')).toBe(bytes);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
      if (original !== undefined) closeSync(original);
      rmSync(temporary, { recursive: true, force: true });
    }
  },
);
