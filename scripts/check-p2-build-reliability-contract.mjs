import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function checkP2BuildReliabilityContract(root, fail) {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  const requireText = (source, text, detail) => {
    if (!source.includes(text)) fail(detail);
  };
  const receipt = read('scripts/build-with-receipt.mjs');
  const closure = read('scripts/build-output-closure.mjs');
  const receiptTest = read('scripts/build-with-receipt.test.mjs');
  const generation = read('scripts/build-development-executable-generation.mjs');
  const generationTest = read('scripts/build-development-executable-generation.test.mjs');
  const executableContract = read('apps/core/src/composition/development-executable-contract.ts');
  const nativeExecutableContract = read('apps/core/src/composition/native-executable-artifact-paths.ts');
  const packageSource = read('package.json');

  requireText(generation, "join(stagingRoot, 'core', 'stable-launcher.cjs')", 'Windows generation lacks the launcher artifact');
  requireText(receipt, 'relative(root, real)', 'build receipt containment is not platform-native');
  requireText(
    receipt,
    ["      ...(process.platform === 'win32' ? ['apps/core/dist/modules/source-evidence/worker/office-worker-entry.js'] : []),", '    ],'].join('\n'),
    'build receipt graph omits the canonical Office worker',
  );
  requireText(
    receiptTest,
    "process.platform === 'win32' ? 'apps/core/dist/modules/source-evidence/worker/office-worker-entry.js' : 'apps/core/dist/main.js'",
    'build receipt adverse test does not bind its required platform output',
  );
  requireText(receiptTest, 'rmSync(protectedPath)', 'build receipt lacks missing-output reuse evidence');
  requireText(receiptTest, "writeFileSync(protectedPath, 'tampered\\n')", 'build receipt lacks drifted-output reuse evidence');
  requireText(closure, "import * as ts from 'typescript/unstable/ast';", 'build output closure lacks its syntax parser owner');
  requireText(closure, 'const { source, diagnostics } = parseSource(path, text);', 'build output closure does not parse generated JavaScript syntax');
  requireText(closure, 'ts.isImportDeclaration(node) || ts.isExportDeclaration(node)', 'build output closure omits static import or re-export dependencies');
  requireText(closure, 'node.expression.kind === ts.SyntaxKind.ImportKeyword', 'build output closure omits literal dynamic imports');
  requireText(closure, "node.expression.text === 'require'", 'build output closure omits literal CommonJS dependencies');
  requireText(closure, "node.expression.text === 'URL'", 'build output closure omits import-meta URL assets');
  requireText(closure, 'BUILD_RECEIPT_OUTPUT_SYNTAX_INVALID', 'build output closure does not fail closed on invalid generated JavaScript');
  if (closure.includes('collect(/\\b(?:import|export)')) fail('build output closure retains the comment-blind JavaScript regex owner');
  requireText(
    receiptTest,
    "test('build output closure parses executable JavaScript syntax without treating comments or strings as dependencies'",
    'build output closure lacks executable syntax and non-runtime text evidence',
  );
  requireText(receiptTest, "import{ui}from'./ui-dependency.js'", 'build receipt does not bind Vite-style minified static imports');
  requireText(
    receiptTest,
    "test('build output closure rejects syntactically invalid JavaScript'",
    'build output closure lacks invalid-generated-JavaScript evidence',
  );
  requireText(packageSource, 'scripts/build-with-receipt.test.mjs', 'build receipt Office-worker adverse test is not gated');
  if (receipt.includes('startsWith(`${repositoryRoot}/`)')) fail('build receipt retains a POSIX-only separator check');
  if (generation.includes('metadata.nlink !== 1n')) fail('development executable rejects pnpm hard-linked source artifacts');
  requireText(
    generation,
    'const executablePaths = contractModule.developmentExecutablePaths(platform);',
    'development executable modes bypass their shared owner',
  );
  requireText(generation, 'executablePaths.has(relativePath)', 'development executable modes ignore the declared paths');
  requireText(generation, 'seenExecutables.size !== executablePaths.size', 'development executable inventory can omit a declared entrypoint');
  requireText(executableContract, '...nativeExecutableArtifactPaths(platform)', 'development executable declaration omits native entrypoints');
  requireText(
    nativeExecutableContract,
    "return new Set(platform === 'darwin' ? ['core/database-checkpoint'] : []);",
    'native executable declaration omits the Mac checkpoint or expands the Windows denominator',
  );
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
    [
      '  assert.deepEqual(',
      "    readFileSync(join(sourceRoot, 'core', 'worker', 'office-worker-entry.js')),",
      "    readFileSync(join(repoRoot, 'apps', 'core', 'dist', 'modules', 'source-evidence', 'worker', 'office-worker-entry.js')),",
      '  );',
    ].join('\n'),
    'packaged Windows Office worker test omits the exact byte comparison',
  );
  requireText(
    generationTest,
    "const stage = (value) => process.stderr.write('SAPILUME_DEVELOPMENT_SMOKE_STAGE:' + value + '\\\\n');",
    'development executable smoke stage diagnostic emission is absent',
  );
  requireText(generationTest, 'USERPROFILE: profilesRoot', 'development executable smoke can fall back to the Windows runner profile');
}
