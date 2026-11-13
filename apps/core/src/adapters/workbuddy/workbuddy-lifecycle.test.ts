import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { managedAgentPaths, resolveInstallLayout, resolveWindowsInstallLayout } from '../../composition/install-layout.js';
import { createProductionLifecycleExternalEffects } from '../../composition/production-lifecycle-external-effects.js';
import { codexPluginTemplatesDir } from '../../composition/paths.js';
import { WorkBuddyInstaller } from './workbuddy-installation.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(platform: NodeJS.Platform = process.platform) {
  const root = mkdtempSync(join(tmpdir(), 'sapi-workbuddy-lifecycle-'));
  roots.push(root);
  const home = join(root, 'home');
  const layout =
    process.platform === 'win32'
      ? resolveWindowsInstallLayout({ USERPROFILE: home, HOME: home, LOCALAPPDATA: join(root, 'local') }, join(root, 'installation'))
      : resolveInstallLayout({ HOME: home }, join(root, 'installation'));
  const paths = managedAgentPaths(layout);
  cpSync(codexPluginTemplatesDir, paths.assets['codex-marketplace'], { recursive: true });
  const profileRoot = join(home, '.workbuddy');
  mkdirSync(profileRoot, { recursive: true });
  const installer = new WorkBuddyInstaller(
    { profileRoot, nodePath: paths.nodePath, bridgeMainPath: paths.assets['workbuddy-connector/main.js'], dataDir: paths.dataDir },
    platform,
  );
  const registry = createProductionLifecycleExternalEffects({
    layout,
    codexRunner: {
      run: async () => {
        throw new Error('NO_OTHER_AGENT');
      },
    },
    cliTimeoutMs: 1000,
  });
  return { root, installer, registry, context: { installationId: randomUUID() } };
}
const kinds = ['workbuddy-hooks', 'workbuddy-mcp', 'workbuddy-installation-identity'] as const;
it.runIf(process.platform === 'darwin' || process.platform === 'win32')(
  'uses the production registry for install, repeat, missing-entry repair and owned uninstall',
  async () => {
    const { installer, registry, context } = fixture();
    const settings = installer.hookDefinition().path;
    const mcp = installer.mcpDefinition().path;
    writeFileSync(settings, JSON.stringify({ theme: 'foreign', hooks: { FutureHook: [{ hooks: [{ command: 'foreign' }] }] } }));
    writeFileSync(mcp, JSON.stringify({ future: true, mcpServers: { foreign: { command: 'foreign' } } }));
    const plan = await registry.planSubset(kinds, context);
    expect(await registry.querySubset(plan, context)).toBe(false);
    await registry.applySubset(plan, context);
    expect(await registry.querySubset(plan, context)).toBe(true);
    await registry.applySubset(plan, context);
    const configured = JSON.parse(readFileSync(settings, 'utf8'));
    delete configured.hooks.Stop;
    writeFileSync(settings, JSON.stringify(configured));
    installer.removeMcp();
    installer.removeInstallationIdentity(context.installationId);
    expect(await registry.querySubset(plan, context)).toBe(false);
    await registry.applySubset(plan, context);
    expect(await registry.querySubset(plan, context)).toBe(true);
    const approvals = join(installer.paths.profileRoot, 'mcp-approvals.json');
    writeFileSync(approvals, JSON.stringify({ ['a'.repeat(64) + '::sapilume-workbuddy']: true, foreign: true }));
    await registry.remove(plan, context);
    await registry.remove(plan, context);
    expect(installer.queryHooks()).toBe('ABSENT');
    expect(installer.queryMcp()).toBe('ABSENT');
    expect(installer.queryInstallationIdentity(context.installationId)).toBe(false);
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ theme: 'foreign', hooks: { FutureHook: [{ hooks: [{ command: 'foreign' }] }] } });
    expect(JSON.parse(readFileSync(mcp, 'utf8'))).toEqual({ future: true, mcpServers: { foreign: { command: 'foreign' } } });
    expect(JSON.parse(readFileSync(approvals, 'utf8'))).toEqual({ foreign: true });
  },
);
it.runIf(process.platform === 'darwin' || process.platform === 'win32')(
  'upgrades attested old Hook and MCP definitions, rejects drift, and resumes idempotently',
  async () => {
    const { installer, registry, context } = fixture();
    installer.applyHooks();
    installer.applyMcp();
    const settings = installer.hookDefinition().path;
    const mcp = installer.mcpDefinition().path;
    const configured = JSON.parse(readFileSync(settings, 'utf8'));
    for (const groups of Object.values(configured.hooks) as Array<Array<{ hooks: Array<{ timeout: number }> }>>) groups[0]!.hooks[0]!.timeout = 8;
    writeFileSync(settings, JSON.stringify(configured));
    const servers = JSON.parse(readFileSync(mcp, 'utf8'));
    servers.mcpServers['sapilume-workbuddy'].syntheticOldDefinition = true;
    writeFileSync(mcp, JSON.stringify(servers));
    const digest = (value: unknown) => 'sha256:' + createHash('sha256').update(canonicalJsonScj1(value)).digest('hex');
    const previous = (await registry.plan(context)).map((effect) =>
      effect.kind === 'workbuddy-hooks'
        ? { ...effect, definitionDigest: digest(installer.observeHookRefresh().definition) }
        : effect.kind === 'workbuddy-mcp'
          ? { ...effect, definitionDigest: digest(installer.observeMcpRefresh().definition) }
          : effect,
    );
    const { replacements } = await registry.prepareRefresh(previous, context);
    expect(replacements.map((value) => value.after.kind)).toEqual(['workbuddy-hooks', 'workbuddy-mcp']);
    servers.mcpServers['sapilume-workbuddy'].syntheticOldDefinition = 'concurrent change';
    writeFileSync(mcp, JSON.stringify(servers));
    await expect(registry.applyRefresh(replacements, context)).rejects.toThrow('WORKBUDDY_CONFIG_DRIFT');
    servers.mcpServers['sapilume-workbuddy'].syntheticOldDefinition = true;
    writeFileSync(mcp, JSON.stringify(servers));
    await registry.applyRefresh(JSON.parse(JSON.stringify(replacements)), context);
    await registry.applyRefresh(replacements, context);
    expect(installer.queryHooks()).toBe('EXACT');
    expect(installer.queryMcp()).toBe('EXACT');
  },
);
it.each(['darwin', 'win32'] as const)(
  'rolls back %s partial Hook repair using exact persisted prestate, without overwriting concurrent changes',
  async (platform) => {
    const { installer } = fixture(platform);
    installer.applyHooks();
    const path = installer.hookDefinition().path;
    const config = JSON.parse(readFileSync(path, 'utf8'));
    delete config.hooks.Stop;
    config.hooks.UserPromptSubmit.push(config.hooks.UserPromptSubmit[0]);
    writeFileSync(path, JSON.stringify(config));
    const before = readFileSync(path, 'utf8');
    const state = await installer.captureHooksState();
    const observed = installer.observeHookRefresh();
    installer.applyHookRefresh(observed.state);
    expect(installer.queryHooks()).toBe('EXACT');
    await installer.restoreHooksState(state);
    await installer.restoreHooksState(state);
    expect(readFileSync(path, 'utf8')).toBe(before);
    installer.applyHooks();
    const changed = JSON.parse(readFileSync(path, 'utf8'));
    changed.theme = 'new foreign choice';
    writeFileSync(path, JSON.stringify(changed));
    await expect(installer.restoreHooksState(state)).rejects.toThrow('WORKBUDDY_CONFIG_DRIFT');
    expect(JSON.parse(readFileSync(path, 'utf8')).theme).toBe('new foreign choice');
  },
);

it.each(['darwin', 'win32'] as const)('repairs %s missing MCP declaration with retained native approval and restores the exact prestate', async (platform) => {
  const { installer } = fixture(platform);
  const approvals = join(installer.paths.profileRoot, 'mcp-approvals.json');
  const trust = JSON.stringify({ ['a'.repeat(64) + '::sapilume-workbuddy']: true, foreign: true });
  writeFileSync(approvals, trust);
  expect(installer.queryMcp()).toBe('PARTIAL_CONFLICT');
  const before = await installer.captureMcpState();
  installer.applyMcp();
  expect(installer.queryMcp()).toBe('EXACT');
  await installer.restoreMcpState(before);
  await installer.restoreMcpState(before);
  expect(installer.queryMcp()).toBe('PARTIAL_CONFLICT');
  expect(readFileSync(approvals, 'utf8')).toBe(trust);
  installer.applyMcp();
  const path = installer.mcpDefinition().path;
  const changed = JSON.parse(readFileSync(path, 'utf8'));
  changed.foreign = true;
  writeFileSync(path, JSON.stringify(changed));
  await expect(installer.restoreMcpState(before)).rejects.toThrow('WORKBUDDY_CONFIG_DRIFT');
  expect(JSON.parse(readFileSync(path, 'utf8')).foreign).toBe(true);
});
