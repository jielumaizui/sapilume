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
    'canonical Office worker omitted from required build outputs',
    'scripts/build-with-receipt.mjs',
    [
      "  ...(process.platform === 'win32' ? ['apps/core/dist/modules/source-evidence/worker/office-worker-entry.js'] : []),",
      "  'apps/core/dist/development-executable/package.json',",
    ].join('\n'),
    "  'apps/core/dist/development-executable/package.json',",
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
    'const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);',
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
    'packaged Office worker identity test omitted',
    'scripts/build-development-executable-generation.test.mjs',
    "test('packaged Windows Office worker is the canonical Core bundle', { skip: process.platform !== 'win32' }, () => {",
    "test('packaged worker identity omitted', () => {",
  ],
  ['build receipt Office-worker adverse test omitted', 'package.json', ' scripts/build-with-receipt.test.mjs', ''],
];
