import {
  NODE_HEADERS_ARTIFACT,
  NODE_VERSION,
  PNPM_ARTIFACT,
  PNPM_VERSION,
  nodeArtifactFor,
  nodeImportLibraryArtifactFor,
  toolchainDirectoryName,
} from './node-toolchain-contract.mjs';

function fail(message) {
  throw new Error(`NODE_TOOLCHAIN_DOWNLOAD_CONTRACT_FAILED: ${message}`);
}

function parseArguments(argv) {
  if (argv.length !== 4 || argv[0] !== '--platform' || argv[2] !== '--arch') {
    fail('usage: --platform <platform> --arch <arch>');
  }
  const platform = argv[1];
  const arch = argv[3];
  if (platform !== 'win32' || !['x64', 'arm64'].includes(arch)) {
    fail('Windows CI accepts only win32 x64 or arm64');
  }
  return { platform, arch };
}

try {
  const { platform, arch } = parseArguments(process.argv.slice(2));
  const node = nodeArtifactFor(platform, arch);
  process.stdout.write(
    `${JSON.stringify({
      schema: 'NODE_TOOLCHAIN_DOWNLOAD_CONTRACT_V3',
      platform,
      arch,
      nodeVersion: NODE_VERSION,
      pnpmVersion: PNPM_VERSION,
      node,
      nodeHeaders: NODE_HEADERS_ARTIFACT,
      nodeImportLibrary: nodeImportLibraryArtifactFor(platform, arch),
      pnpm: PNPM_ARTIFACT,
      toolchainDirectory: toolchainDirectoryName(platform, arch),
    })}\n`,
  );
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
