import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { prepareTrustedPackageUpgrade, resumeTrustedPackageUpgradeRollback } from '../composition/package-upgrade.js';

type UpgradeInput = Parameters<typeof prepareTrustedPackageUpgrade>[0];
type IsolatedUpgradeInput = UpgradeInput & {
  readonly isolationRoot: string;
  readonly isolationToken: string;
};

const rootTokens = new Map<string, string>();

export function isolatedPackageUpgradeToken(isolationRoot: string): string {
  const root = realpathSync.native(resolve(isolationRoot));
  const existing = rootTokens.get(root);
  if (existing !== undefined) return existing;
  const created = randomBytes(16).toString('base64url');
  rootTokens.set(root, created);
  return created;
}

/** Test-only first consumer. It refuses default-user roots and any path that escapes its explicit root anchor. */
export function runIsolatedPackageUpgrade(input: IsolatedUpgradeInput, mode: 'resume-rollback'): Promise<void>;
export function runIsolatedPackageUpgrade(input: IsolatedUpgradeInput): ReturnType<typeof prepareTrustedPackageUpgrade>;
export async function runIsolatedPackageUpgrade(input: IsolatedUpgradeInput, mode?: 'resume-rollback') {
  const root = realpathSync.native(resolve(input.isolationRoot));
  const userHome = realpathSync.native(homedir());
  if (root === userHome || input.isolationToken !== rootTokens.get(root)) throw new Error('ISOLATED_PACKAGE_UPGRADE_TOKEN_INVALID');
  const contained = (path: string): boolean => {
    if (!isAbsolute(path)) return false;
    const pathRelative = relative(root, resolve(path));
    return pathRelative !== '' ? !pathRelative.startsWith('..') && !isAbsolute(pathRelative) : true;
  };
  const paths = [
    input.store.path,
    input.packagePath,
    input.operationsRoot,
    input.executableGenerationsRoot,
    input.dataGenerationsRoot,
    input.backupRoot,
    input.isolatedTempRoot,
  ];
  if (!paths.every(contained)) throw new Error('ISOLATED_PACKAGE_UPGRADE_PATH_ESCAPE');
  if (mode === 'resume-rollback') return resumeTrustedPackageUpgradeRollback(input);
  return prepareTrustedPackageUpgrade(input);
}
