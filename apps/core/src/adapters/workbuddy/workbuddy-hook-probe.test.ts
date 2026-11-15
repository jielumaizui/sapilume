import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FileWorkBuddyHookProbe } from './workbuddy-hook-probe.js';
import { WorkBuddyInstaller } from './workbuddy-installation.js';

let root: string;
let installer: WorkBuddyInstaller;
let probe: FileWorkBuddyHookProbe;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sapi-workbuddy-hook-probe-'));
  const paths = { profileRoot: root, nodePath: process.execPath, bridgeMainPath: join(root, 'synthetic-main.js'), dataDir: join(root, 'data') };
  installer = new WorkBuddyInstaller(paths);
  probe = new FileWorkBuddyHookProbe(paths);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
it('reports absent Hooks without creating or claiming configuration', async () => {
  await expect(probe.probeWorkBuddyHooks()).resolves.toEqual({ configured: false, definitionDigest: null, ownership: 'ABSENT', error: null });
});
it('reports the installed definition and withdraws it when an owned event is missing', async () => {
  installer.applyHooks();
  await expect(probe.probeWorkBuddyHooks()).resolves.toEqual({
    configured: true,
    definitionDigest: installer.hookDefinition().definitionDigest,
    ownership: 'EXACT',
    error: null,
  });
  const path = installer.hookDefinition().path;
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  delete settings.hooks.Stop;
  writeFileSync(path, JSON.stringify(settings));
  const before = readFileSync(path, 'utf8');
  await expect(probe.probeWorkBuddyHooks()).resolves.toEqual({ configured: false, definitionDigest: null, ownership: 'PARTIAL_CONFLICT', error: null });
  expect(readFileSync(path, 'utf8')).toBe(before);
});
it('reports unreadable native configuration without rewriting it', async () => {
  const path = installer.hookDefinition().path;
  writeFileSync(path, '{invalid synthetic json');
  await expect(probe.probeWorkBuddyHooks()).resolves.toEqual({ configured: false, definitionDigest: null, error: 'WORKBUDDY_CONFIG_UNREADABLE' });
  expect(readFileSync(path, 'utf8')).toBe('{invalid synthetic json');
});
