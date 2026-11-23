// Isolated integration fixture: only the selected production local file owner
// may mutate its temporary profile. Services, credentials and CLI are forbidden.
import fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { resolveInstallLayout } from '../../dist/composition/install-layout.js';
import { executeInstallationReset, planInstallationReset } from '../../dist/composition/installation-reset.js';
import { LifecycleExternalEffectRegistry } from '../../dist/composition/lifecycle-external-effects.js';
import { createProductionLifecycleExternalEffects } from '../../dist/composition/production-lifecycle-external-effects.js';

const [dataDir, digest, kind] = process.argv.slice(2);
if (
  ![
    'claude-code-installation-identity',
    'workbuddy-installation-identity',
    'hermes-installation-identity',
    'cline-installation-identity',
    'cline-plugin',
    'cline-session-shutdown-hook',
    'opencode-plugin',
    'opencode-installation-identity',
  ].includes(kind)
)
  throw new Error('invalid local unlink effect');
const temporary = dirname(dataDir);
if (basename(dataDir) !== 'installation' || !basename(temporary).startsWith('sapilume-reset-local-unlink-')) throw new Error('invalid local unlink fixture');
const layout = resolveInstallLayout({ HOME: join(temporary, 'home'), CLINE_HOME: join(temporary, 'cline') }, dataDir);
const forbidden = () => {
  throw new Error('unexpected external operation in local unlink fixture');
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
  managedExternalEffects: createProductionLifecycleExternalEffects({
    layout,
    cliTimeoutMs: 1_000,
    codexRunner: { run: forbidden },
    hermesRunner: { run: forbidden },
  }),
};
// This fixture installs one real owner, so its lifecycle inventory is that
// subset. Query/removal/intent handling remain the production implementations.
owners.managedExternalEffects.plan = (context) => owners.managedExternalEffects.planSubset([kind], context);
if (digest) {
  fs.writeSync(1, JSON.stringify(await executeInstallationReset({ ...owners, planDigest: digest })));
} else {
  const plan = await planInstallationReset(owners);
  fs.writeSync(1, JSON.stringify(plan));
  await executeInstallationReset({ ...owners, planDigest: plan.planDigest });
  throw new Error('native crash cut was not reached');
}
