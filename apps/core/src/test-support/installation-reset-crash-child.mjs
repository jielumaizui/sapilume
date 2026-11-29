// Runs only against the calling test's synthetic root. Native mutations are forbidden.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { resolveInstallLayout } from '../../dist/composition/install-layout.js';
import { InstallationResetProgress } from '../../dist/composition/installation-reset-progress.js';
import { LifecycleExternalEffectRegistry } from '../../dist/composition/lifecycle-external-effects.js';

const [dataDir, cut, digest] = process.argv.slice(2);
if (basename(dataDir) !== 'installation' || !basename(dirname(dataDir)).startsWith('sapilume-reset-crash-')) throw new Error('invalid crash fixture');
const layout = resolveInstallLayout({ HOME: join(dirname(dataDir), 'home') }, dataDir);
const forbidden = () => {
  throw new Error('unexpected native mutation in filesystem-only reset');
};
const owners = {
  layout,
  defaultDataDir: dataDir,
  launcher: {
    serviceKind: 'macos-launch-agent',
    serviceId: layout.coreServiceId,
    definitionPath: layout.coreServiceDefinitionPath,
    renderDefinition: JSON.stringify,
    readInstalledDefinition: () => null,
    isLoaded: async () => false,
    loadedPid: async () => null,
    unload: forbidden,
    uninstall: forbidden,
    install: forbidden,
    kickstart: forbidden,
    removeDefinition: forbidden,
  },
  credentials: { read: forbidden, create: forbidden, delete: forbidden, isPresent: forbidden },
  legacyExternalEffects: new LifecycleExternalEffectRegistry([]),
  managedExternalEffects: new LifecycleExternalEffectRegistry([]),
};
const servicePath = join(dirname(dataDir), 'synthetic-service.json');
if (fs.existsSync(servicePath)) {
  const readService = () => JSON.parse(fs.readFileSync(servicePath, 'utf8'));
  const writeService = (state) => fs.writeFileSync(servicePath, JSON.stringify(state), { mode: 0o600 });
  owners.launcher.readInstalledDefinition = () => readService().definition;
  owners.launcher.isLoaded = async () => readService().loaded;
  owners.launcher.loadedPid = async () => (readService().loaded ? 1234 : null);
  owners.launcher.unload = async (descriptor) => {
    const state = readService();
    if (state.definition !== JSON.stringify(descriptor)) throw new Error('synthetic service changed');
    writeService({ ...state, loaded: false });
    if (cut === 'SERVICE_UNLOADED') process.kill(process.pid, 'SIGKILL');
  };
  owners.launcher.uninstall = async (descriptor) => {
    await owners.launcher.unload(descriptor);
    writeService({ definition: null, loaded: false });
    if (cut === 'SERVICE_REMOVED') process.kill(process.pid, 'SIGKILL');
  };
  owners.launcher.restoreAfterReset = async (descriptor, wasLoaded) => {
    const state = readService();
    const definition = JSON.stringify(descriptor);
    if (state.definition !== null && state.definition !== definition) throw new Error('synthetic service replaced');
    writeService({ definition, loaded: wasLoaded });
  };
}
// These effects use only the fixture's direct files, with synchronous removal.
// They exercise durable control flow, not native CLI process retirement.
const registration = join(dirname(dataDir), 'synthetic-registration');
const syntheticEffect = {
  kind: process.env.SAPILUME_TEST_RESET_REGISTRATION_KIND,
  objectRef: registration,
  definitionDigest: `sha256:${createHash('sha256').update('synthetic registration').digest('hex')}`,
};
owners.managedExternalEffects = new LifecycleExternalEffectRegistry([
  {
    kind: syntheticEffect.kind,
    plan: async () => syntheticEffect,
    query: async () => (fs.existsSync(registration) ? syntheticEffect : null),
    apply: forbidden,
    ...(cut === 'UNBOUND_REGISTRATION' || cut === 'REFUSE_UNBOUND_RESUME'
      ? {
          resetRegistration: () => ({
            kind: syntheticEffect.kind === 'openclaw-plugin-registration' ? 'openclaw' : 'codex',
            capture: async () => undefined,
            retire: forbidden,
          }),
        }
      : {}),
    remove: async (_effect, _context, onRemovalSettled) => {
      fs.unlinkSync(registration);
      if (cut === 'EFFECT_REMOVED') process.kill(process.pid, 'SIGKILL');
      if (cut === 'EFFECT_BEFORE_SETTLEMENT_ERROR') throw new Error('registration removal failed before publishing settlement');
      onRemovalSettled?.();
      if (cut === 'EFFECT_SETTLED') process.kill(process.pid, 'SIGKILL');
    },
  },
]);
owners.credentials.delete = async (service, account) => {
  if (service !== 'synthetic-reset' || account !== 'synthetic-account') forbidden();
  const selected = fs.existsSync(credentialPath) ? credentialPath : otherCredentialPath;
  fs.rmSync(selected, { force: true });
  if (cut === 'CREDENTIAL_POSTCHECK_FAILED') {
    fs.writeFileSync(otherCredentialPath, 'same account in another fixture store', { flag: 'wx', mode: 0o600 });
    throw Object.assign(new Error('fixture metadata lookup found another credential after deletion'), { code: 'MACOS_KEYCHAIN_DELETE_OUTCOME_UNCONFIRMED' });
  }
  if (cut === 'CREDENTIAL_REMOVED') process.kill(process.pid, 'SIGKILL');
};
const credentialPath = join(dirname(dataDir), 'synthetic-credential');
const otherCredentialPath = join(dirname(dataDir), 'second-store-credential');
if (cut === 'NO_CREDENTIAL_MUTATION' || cut === 'CREDENTIAL_ABSENCE_OBSERVED') fs.rmSync(credentialPath, { force: true });
owners.credentials.isPresent = (service, account) => {
  if (service !== 'synthetic-reset' || account !== 'synthetic-account') forbidden();
  const present = fs.existsSync(credentialPath) || fs.existsSync(otherCredentialPath);
  if (cut === 'CREDENTIAL_ABSENCE_OBSERVED') process.kill(process.pid, 'SIGKILL');
  return present;
};
const writeProgress = InstallationResetProgress.prototype.write;
InstallationResetProgress.prototype.write = function (change) {
  const pending = this.value.pending;
  const pendingKind = pending?.kind === 'EFFECT_SETTLED' ? 'EFFECT' : pending?.kind;
  writeProgress.call(this, change);
  if (
    (pendingKind !== undefined && change.pending === null && cut === pendingKind + '_RESULT_PUBLISHED') ||
    (cut === 'EFFECT_INTENT' && change.pending?.kind === 'EFFECT') ||
    (cut === 'EFFECT_DONE' && change.effectsRemoved === 1) ||
    (cut === 'CREDENTIAL_INTENT' && change.pending?.kind === 'CREDENTIAL') ||
    (cut === 'NO_CREDENTIAL_MUTATION' && change.pending?.kind === 'CREDENTIAL') ||
    (cut === 'NO_SERVICE_MUTATION' && change.pending?.kind === 'SERVICE') ||
    (cut === 'COMPLETE' && change.complete)
  )
    process.kill(process.pid, 'SIGKILL');
};
const { executeInstallationReset, planInstallationReset } = await import('../../dist/composition/installation-reset.js');
if (cut === 'FIFO_REPLACEMENT') {
  const target = join(dataDir, 'swap-target');
  const fifo = join(dirname(dataDir), 'fifo');
  fs.writeFileSync(target, 'synthetic');
  execFileSync('/usr/bin/mkfifo', [fifo]);
  let swapped = false;
  const observe = fs.lstatSync;
  fs.lstatSync = (...args) => {
    const result = observe(...args);
    if (args[0] === target && !swapped) {
      fs.renameSync(fifo, target);
      swapped = true;
    }
    return result;
  };
  syncBuiltinESMExports();
  try {
    await planInstallationReset(owners);
    throw new Error('expected changed file refusal');
  } catch (error) {
    if (!swapped || !/NO_FOLLOW_REGULAR_FILE_INVALID|CONNECTOR_PATH|identity changed/u.test(String(error))) throw error;
    fs.writeSync(1, 'FIFO_REJECTED');
  }
} else if (cut === 'PLAN_REPLACED_SAME_BYTES' || cut === 'PLAN_REPLACED_FIFO') {
  const plan = await planInstallationReset(owners);
  const target = join(plan.recoveryDirectory, 'reset-plan.json');
  const replacement = join(dirname(dataDir), 'replacement');
  const sync = fs.fsyncSync;
  let swapped;
  fs.fsyncSync = (fd) => {
    sync(fd);
    const current = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!swapped && current && opened.dev === current.dev && opened.ino === current.ino) {
      if (cut === 'PLAN_REPLACED_FIFO') execFileSync('/usr/bin/mkfifo', [replacement]);
      else fs.copyFileSync(target, replacement);
      fs.renameSync(replacement, target);
      swapped = fs.lstatSync(target, { bigint: true });
    }
  };
  syncBuiltinESMExports();
  try {
    await executeInstallationReset({ ...owners, planDigest: plan.planDigest });
    throw new Error('expected reset plan replacement refusal');
  } catch (error) {
    if (!swapped || !String(error).includes('saved reset plan changed while reading')) throw error;
    const retained = fs.lstatSync(target, { bigint: true });
    if (retained.ino !== swapped.ino || retained.dev !== swapped.dev || fs.existsSync(join(plan.recoveryDirectory, 'installation-root'))) throw error;
    fs.writeSync(1, 'PLAN_REPLACEMENT_PRESERVED');
  }
} else if (cut === 'resume' || cut === 'REFUSE_UNBOUND_RESUME') {
  fs.writeSync(1, JSON.stringify(await executeInstallationReset({ ...owners, planDigest: digest })));
} else {
  const plan = await planInstallationReset(owners);
  fs.writeSync(1, JSON.stringify(plan));
  const archive = join(plan.recoveryDirectory, 'installation-root');
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    const archiveMove = from === dataDir && to === archive;
    if (archiveMove && cut === 'PLAN_WRITTEN') process.kill(process.pid, 'SIGKILL');
    rename(from, to);
    if (from === plan.stagingDirectory && to === dataDir && cut === 'UNBOUND_PROGRESS') {
      InstallationResetProgress.read(plan.recoveryDirectory, plan.planDigest, plan.externalEffects.length, plan.credentialRefs.length).write({
        forwardOnly: true,
      });
      process.kill(process.pid, 'SIGKILL');
    }
    if ((archiveMove && cut === 'OLD_ROOT_MOVED') || (from === plan.stagingDirectory && to === dataDir && cut === 'FRESH_ROOT_PUBLISHED')) {
      process.kill(process.pid, 'SIGKILL');
    }
  };
  syncBuiltinESMExports();
  await executeInstallationReset({ ...owners, planDigest: plan.planDigest });
  if (cut !== 'NO_SERVICE_MUTATION' && cut !== 'NO_CREDENTIAL_MUTATION') throw new Error('expected crash cut did not execute');
}
