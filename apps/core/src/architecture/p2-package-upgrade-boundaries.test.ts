import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const coreSource = join(repoRoot, 'apps', 'core', 'src');
const read = (path: string): string => readFileSync(join(coreSource, path), 'utf8');

function productionSources(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) {
        if (name !== 'test-support' && name !== 'testing') walk(path);
      } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) files.push(path);
    }
  };
  walk(root);
  return files;
}

describe('P2-06F package upgrade owner boundaries', () => {
  it('keeps the isolated signer/policy/path harness outside production composition and package exports', () => {
    const packageJson = JSON.parse(readFileSync(join(repoRoot, 'apps', 'core', 'package.json'), 'utf8')) as {
      exports: Record<string, unknown>;
      bin: Record<string, string>;
    };
    expect(Object.keys(packageJson.exports).some((key) => /package|upgrade|trust/iu.test(key))).toBe(false);
    expect(Object.values(packageJson.bin).some((path) => /test-support|isolated-package/iu.test(path))).toBe(false);
    const offenders = productionSources(coreSource).filter((path) => /from ['"][^'"]*test-support\/isolated-package-upgrade/u.test(readFileSync(path, 'utf8')));
    expect(offenders).toEqual([]);
    expect(productionSources(coreSource).filter((path) => readFileSync(path, 'utf8').includes('PUBLIC_TEST_VECTOR_NOT_A_TRUST_KEY'))).toEqual([]);
    const publishedRoot = join(repoRoot, 'apps', 'core', 'dist', 'development-executable');
    const publishedFiles: string[] = [];
    const walkPublished = (directory: string): void => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        if (statSync(path).isDirectory()) walkPublished(path);
        else publishedFiles.push(path);
      }
    };
    walkPublished(publishedRoot);
    expect(publishedFiles.filter((path) => /test-support|sapkg-reference|isolated-package-upgrade/iu.test(path))).toEqual([]);
    expect(publishedFiles.filter((path) => readFileSync(path).includes(Buffer.from('PUBLIC_TEST_VECTOR_NOT_A_TRUST_KEY')))).toEqual([]);
  });

  it('keeps candidate child source free of network, remote-model, FFI, signal and process-spawn APIs', () => {
    const candidate = [read('candidate-attestation-main.ts'), read('composition/artifact-path-v1.ts'), read('support/canonical-json.ts')].join('\n');
    for (const forbidden of [
      /node:(?:net|http|https|tls|dgram|child_process|worker_threads)/u,
      /\bfetch\s*\(/u,
      /\bWebSocket\b/u,
      /\.listen\s*\(/u,
      /process\.kill\s*\(/u,
      /process\.dlopen\s*\(/u,
      /\bffi\b/iu,
      /remote-model|openai|anthropic/iu,
    ])
      expect(candidate).not.toMatch(forbidden);
    expect(candidate).toContain("immutableDatabaseUrl.searchParams.set('immutable', '1')");
    expect(candidate).toContain('new DatabaseSync(immutableDatabaseUrl, { readOnly: true');
    const parent = read('composition/package-candidate.ts');
    expect(parent).toContain("from './bounded-child-process.js'");
    expect(parent).not.toMatch(/node:child_process|\bspawn\s*\(/u);
    expect(parent).not.toContain('...process.env');
  });

  it('does not revive online DB swap, automatic download/update, a package trust root or a second operation store', () => {
    const sources = [
      read('composition/package-upgrade.ts'),
      read('composition/package-upgrade-activation.ts'),
      read('composition/package-candidate.ts'),
      read('composition/package-trust-policy.ts'),
    ].join('\n');
    expect(read('composition/package-upgrade.ts')).toContain("from './backup-restore.js'");
    expect(sources).not.toMatch(/offline-restore\.js|recoverInterruptedSwitch|writeBackupArchive/u);
    expect(sources).not.toMatch(/download|update scheduler|setInterval\s*\(/iu);
    expect(sources).not.toMatch(/PRIVATE KEY|BEGIN PRIVATE|production[_-]?key/iu);
    expect(sources).not.toMatch(/package[_-]?(?:operation|upgrade)[_-]?(?:store|registry|journal)/iu);
  });

  it('keeps previous-build rollback bootstrap version-opaque', () => {
    const bootstrap = read('composition/stable-core-bootstrap.ts');
    expect(bootstrap).toContain("from './stable-launcher-files.js'");
    expect(bootstrap).not.toMatch(/installation-lifecycle-store|readV3|readBeforePackageUpgrade|PACKAGE_UPGRADE_PHASE/u);
    const main = read('main.ts');
    expect(main).toMatch(
      /if \(rollbackAttempt\)[\s\S]*acknowledgeStableRollbackBootstrap[\s\S]*return true;[\s\S]*const ready = await attestStableCoreActivation/u,
    );
  });

  it('keeps the package gates on the published runtime and in the aggregate performance denominator', () => {
    const rootPackage = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(rootPackage.scripts?.['test:p2-package']).toBe('node scripts/p2-package-gate.mjs test');
    expect(rootPackage.scripts?.['test:performance:p2-package']).toBe('node scripts/p2-package-gate.mjs performance');
    expect(rootPackage.scripts?.['test:performance']?.split(' && ')).toContain('pnpm test:performance:p2-platform-reliability');
    expect(readFileSync(join(repoRoot, 'scripts/p2-performance-command-plan.mjs'), 'utf8')).toContain("gateFile: 'p2-package-gate.mjs'");
    const gate = readFileSync(join(repoRoot, 'scripts', 'p2-package-gate.mjs'), 'utf8');
    expect(gate).toContain('createP2GateRuntime({');
    expect(gate).toContain('requireNativeHeaders: true');
  });
});
