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
    'canonical Office worker omitted from build receipt',
    'scripts/build-with-receipt.mjs',
    "'apps/core/dist/modules/source-evidence/worker/office-worker-entry.js'",
    "'apps/core/dist/modules/source-evidence/worker/office-worker-entry.missing.js'",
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
