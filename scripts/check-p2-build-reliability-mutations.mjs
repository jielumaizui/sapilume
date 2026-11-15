export const BUILD_RELIABILITY_MUTATIONS = [
  [
    'verified headers omitted from Windows receipt',
    'scripts/p2-windows-ci-receipt.mjs',
    '      nodeHeadersArtifactSha256: NODE_HEADERS_ARTIFACT.sha256,\n',
    '',
  ],
  [
    'verified node.lib omitted from Windows receipt',
    'scripts/p2-windows-ci-receipt.mjs',
    '      nodeImportLibraryArtifactSha256: nodeImportLibraryArtifact.sha256,\n',
    '',
  ],
  [
    'development executable source mutation check omitted',
    'scripts/build-development-executable-generation.mjs',
    '    before.sha256 !== after.sha256 ||\n',
    '',
  ],
  [
    'canonical Office worker omitted from the Core output graph',
    'scripts/build-with-receipt.mjs',
    ["      ...(process.platform === 'win32' ? ['apps/core/dist/modules/source-evidence/worker/office-worker-entry.js'] : []),", '    ],'].join('\n'),
    '    ],',
  ],
  [
    'build output closure regresses to a non-syntax JavaScript owner',
    'scripts/build-output-closure.mjs',
    'const { source, diagnostics } = parseSource(path, text);',
    'const source = { parseDiagnostics: [], statements: [] };',
  ],
  [
    'build output closure omits minified static imports',
    'scripts/build-output-closure.mjs',
    'ts.isImportDeclaration(node) || ts.isExportDeclaration(node)',
    'ts.isExportDeclaration(node)',
  ],
  [
    'canonical Office worker copy owner omitted from development executable',
    'scripts/build-development-executable-generation.mjs',
    "    join(coreRoot, 'dist', 'modules', 'source-evidence', 'worker', 'office-worker-entry.js'),\n",
    "    join(coreRoot, 'src', 'modules', 'source-evidence', 'worker', 'office-worker-entry.ts'),\n",
  ],
  [
    'packaged Office worker test drops its byte comparison assertion',
    'scripts/build-development-executable-generation.test.mjs',
    "  assert.deepEqual(\n    readFileSync(join(sourceRoot, 'core', 'worker', 'office-worker-entry.js')),",
    "  Array.of(\n    readFileSync(join(sourceRoot, 'core', 'worker', 'office-worker-entry.js')),",
  ],
  ['build receipt Office-worker adverse test omitted', 'package.json', ' scripts/build-with-receipt.test.mjs', ''],
  [
    'development executable bypasses the shared executable declarations',
    'scripts/build-development-executable-generation.mjs',
    'const executablePaths = contractModule.developmentExecutablePaths(platform);',
    'const executablePaths = new Set();',
  ],
  [
    'development executable omits its native executable declarations',
    'apps/core/src/composition/development-executable-contract.ts',
    '...nativeExecutableArtifactPaths(platform)',
    '',
  ],
  [
    'native executable declaration drops the Mac checkpoint',
    'apps/core/src/composition/native-executable-artifact-paths.ts',
    "return new Set(platform === 'darwin' ? ['core/database-checkpoint'] : []);",
    'return new Set();',
  ],
];
