export const NODE_VERSION = '24.19.0';
export const PNPM_VERSION = '10.30.3';
export const PNPM_ARTIFACT = Object.freeze({
  name: 'pnpm-10.30.3.tgz',
  url: 'https://registry.npmjs.org/pnpm/-/pnpm-10.30.3.tgz',
  bytes: 4491640,
  sha256: 'ff0a72140f6a6d66c0b284f6c9560aff605518e28c29aeac25fb262b74331588',
  integrity: 'sha512-yWHR4KLY41TsqlFmuCJRZmi39Ey1vZUSLVkN2Bki9gb1RzttI+xKW+Bef80Y6EiNR9l4u+mBhy8RRdBumnQAFw==',
  entrypointSha256: 'b276da51dc8ca5b0d3ee3371695b50fc8b3244b281b091c63a3f082a88dadeb9',
  distEntrypointSha256: 'e7499b13968f344210a03c50efa23139eba1207ee8a3ec0e3e44e0d35a4fb2ea',
});

export const NODE_HEADERS_ARTIFACT = Object.freeze({
  name: 'node-v24.19.0-headers.tar.gz',
  url: 'https://nodejs.org/dist/v24.19.0/node-v24.19.0-headers.tar.gz',
  bytes: 9967494,
  sha256: '54f14a297d47ea0794fe272363703d9dc419c96ac68f20d890f98b63754a3e4c',
});

const NODE_IMPORT_LIBRARY_ARTIFACTS = Object.freeze({
  'win32/arm64': Object.freeze({
    name: 'node-v24.19.0-win-arm64-node.lib',
    url: 'https://nodejs.org/dist/v24.19.0/win-arm64/node.lib',
    bytes: 2987900,
    sha256: '88dea6ff6656445ee22ed8843816d8d90d707c3d05228bd0a3ad56ea30e8a395',
  }),
  'win32/x64': Object.freeze({
    name: 'node-v24.19.0-win-x64-node.lib',
    url: 'https://nodejs.org/dist/v24.19.0/win-x64/node.lib',
    bytes: 2988248,
    sha256: '63ec831bbf164d1b23197d6fac1944dfb146534e332889ca0755d250e8dedff9',
  }),
});

export function nodeImportLibraryArtifactFor(platform, arch) {
  const artifact = NODE_IMPORT_LIBRARY_ARTIFACTS[`${platform}/${arch}`];
  if (artifact === undefined) throw new Error(`unsupported Node import library target: ${platform}/${arch}`);
  return artifact;
}

const NODE_ARTIFACTS = Object.freeze({
  'darwin/arm64': Object.freeze({
    name: 'node-v24.19.0-darwin-arm64.tar.xz',
    sha256: '3f1cf157479c1480352083105e13faf9d008ede98e7e157746b6df940d197b94',
  }),
  'darwin/x64': Object.freeze({
    name: 'node-v24.19.0-darwin-x64.tar.xz',
    sha256: 'd35e95230f46f6f0751df497c56622c6735e05d5e1fb1630996a005b9d328fe4',
  }),
  'win32/arm64': Object.freeze({
    name: 'node-v24.19.0-win-arm64.zip',
    sha256: '8502f4a50b458d4cc38ed8f2001556c2cd239d464920f74017926ccb1e1c157f',
  }),
  'win32/x64': Object.freeze({
    name: 'node-v24.19.0-win-x64.zip',
    sha256: '57f71ab3652e797d84acddc79c81cc9ff1c6ddb2a1974cdb83f00fee9bff4c73',
  }),
});

export function nodeArtifactFor(platform, arch) {
  const artifact = NODE_ARTIFACTS[`${platform}/${arch}`];
  if (artifact === undefined) {
    throw new Error(`unsupported Node toolchain target: ${platform}/${arch}`);
  }
  return Object.freeze({
    ...artifact,
    url: `https://nodejs.org/dist/v${NODE_VERSION}/${artifact.name}`,
  });
}

export function toolchainDirectoryName(platform, arch) {
  nodeArtifactFor(platform, arch);
  return `node-v${NODE_VERSION}-pnpm-${PNPM_VERSION}-${platform}-${arch}`;
}

export function runtimeNodeRelativePath(platform) {
  if (platform === 'darwin') return 'runtime/bin/node';
  if (platform === 'win32') return 'runtime/node.exe';
  throw new Error(`unsupported Node toolchain platform: ${platform}`);
}

function json(value) {
  return JSON.stringify(value);
}

function inventoryFileEntry(path, descriptor) {
  return `{"bytes":${descriptor.bytes},"modeClass":${json(descriptor.modeClass)},"path":${json(path)},"sha256":${json(descriptor.sha256)}}`;
}

export function runtimeInventoryBytes(files) {
  return Buffer.from(`{"files":[${files.map((file) => inventoryFileEntry(file.path, file)).join(',')}],"schema":"NODE_RUNTIME_FILES_V1"}`, 'utf8');
}

export function pnpmInventoryBytes(files) {
  return Buffer.from(`{"files":[${files.map((file) => inventoryFileEntry(file.path, file)).join(',')}],"schema":"PNPM_TOOL_FILES_V1"}`, 'utf8');
}

export function toolchainInventoryBytes(inventory) {
  const fields = [
    `{"arch":${json(inventory.arch)}`,
    `,"nodeVersion":${json(NODE_VERSION)}`,
    `,"platform":${json(inventory.platform)}`,
    `,"pnpmFiles":[${inventory.pnpmFiles.map((file) => inventoryFileEntry(file.path, file)).join(',')}]`,
    `,"pnpmVersion":${json(PNPM_VERSION)}`,
    `,"runtimeFiles":[${inventory.runtimeFiles.map((file) => inventoryFileEntry(file.path, file)).join(',')}]`,
    ',"schema":"NODE_TOOLCHAIN_INVENTORY_V1"}',
  ];
  return Buffer.from(fields.join(''), 'utf8');
}
