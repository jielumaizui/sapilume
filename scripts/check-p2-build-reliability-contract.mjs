import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function checkP2BuildReliabilityContract(root, fail) {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const requireText = (source, text, detail) => {
    if (!source.includes(text)) fail(detail);
  };
  const receipt = read('scripts/build-with-receipt.mjs');
  const receiptTest = read('scripts/build-with-receipt.test.mjs');
  const generation = read('scripts/build-development-executable-generation.mjs');
  const generationTest = read('scripts/build-development-executable-generation.test.mjs');
  const executableContract = read('apps/core/src/composition/development-executable-contract.ts');
  const packageSource = read('package.json');

  requireText(generation, "join(stagingRoot, 'core', 'stable-launcher.cjs')", 'Windows generation lacks the launcher artifact');
  requireText(receipt, 'relative(repositoryRoot, real)', 'build receipt containment is not platform-native');
  requireText(
    receipt,
    "'apps/core/dist/modules/source-evidence/worker/office-worker-entry.js'",
    'build receipt can reuse a missing or drifted canonical Office worker',
  );
  requireText(
    receiptTest,
    "process.platform === 'win32' ? 'apps/core/dist/modules/source-evidence/worker/office-worker-entry.js' : 'apps/core/dist/main.js'",
    'build receipt adverse test does not bind its required platform output',
  );
  requireText(receiptTest, 'rmSync(protectedPath)', 'build receipt lacks missing-output reuse evidence');
  requireText(receiptTest, "writeFileSync(protectedPath, 'tampered\\n')", 'build receipt lacks drifted-output reuse evidence');
  requireText(packageSource, 'scripts/build-with-receipt.test.mjs', 'build receipt Office-worker adverse test is not gated');
  if (receipt.includes('startsWith(`${repositoryRoot}/`)')) fail('build receipt retains a POSIX-only separator check');
  if (generation.includes('metadata.nlink !== 1n')) fail('development executable rejects pnpm hard-linked source artifacts');
  requireText(generation, "new Set(['candidate/main.mjs', 'core/main.mjs'])", 'development executable modes lack an explicit owner');
  requireText(executableContract, 'developmentExecutablePaths', 'development executable path declarations have no shared runtime owner');
  for (const path of ['candidate/main.mjs', 'core/main.mjs']) {
    requireText(executableContract, path, `development executable declaration omits ${path}`);
  }
  requireText(generation, 'before.sha256 !== after.sha256', 'development executable does not detect source mutation during copy');
  requireText(
    generation,
    "join(coreRoot, 'dist', 'modules', 'source-evidence', 'worker', 'office-worker-entry.js')",
    'development executable does not consume the canonical Office worker bundle',
  );
  requireText(generation, "if (platform === 'win32')", 'development executable has no explicit Windows artifact boundary');
  requireText(
    generation,
    "join(coreRoot, 'src', 'modules', 'source-evidence', 'worker', 'office-worker-entry.ts')",
    'macOS Office worker generation drifted from its baseline source owner',
  );
  requireText(generation, '[textOnlyCanvasPlugin]', 'macOS Office worker generation lost its text-only canvas owner');
  requireText(generationTest, "process.platform === 'win32' ? 60_000 : 25_000", 'development executable smoke lacks a Windows cold-start budget');
  requireText(
    generationTest,
    "test('packaged Windows Office worker is the canonical Core bundle', { skip: process.platform !== 'win32' }, () => {",
    'packaged Windows Office worker identity lacks executable evidence',
  );
  requireText(generationTest, 'SAPILUME_DEVELOPMENT_SMOKE_STAGE:', 'development executable smoke timeout lacks stage diagnostics');
  requireText(generationTest, 'USERPROFILE: profilesRoot', 'development executable smoke can fall back to the Windows runner profile');
}
