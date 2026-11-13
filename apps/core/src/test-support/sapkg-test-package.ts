import { createHash, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-version';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { developmentExecutablePaths } from '../composition/development-executable-contract.js';
import type { SapkgManifestV1 } from '../composition/package-format.js';

export interface SapkgTestFile {
  readonly path: string;
  readonly content: Buffer;
  readonly modeClass: 'REGULAR_0644' | 'EXECUTABLE_0755';
}

/** Signed negative fixtures may carry a rejected version; they are not verified production manifests. */
type SapkgTestManifest = Omit<SapkgManifestV1, 'connectorVersion'> & { readonly connectorVersion: number };

export function readSapkgTestFiles(root: string): readonly SapkgTestFile[] {
  const files: SapkgTestFile[] = [];
  const executablePaths = developmentExecutablePaths();
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const relativePath = relative(root, path).split(sep).join('/');
        files.push({
          path: relativePath,
          content: readFileSync(path),
          modeClass:
            executablePaths.has(relativePath) || Number(lstatSync(path, { bigint: true }).mode & 0o777n) === 0o700 ? 'EXECUTABLE_0755' : 'REGULAR_0644',
        });
      } else throw new Error('SAPKG test source contains an unsupported object');
    }
  };
  walk(root);
  return Object.freeze(files);
}

const u16 = (value: number): Buffer => {
  const bytes = Buffer.allocUnsafe(2);
  bytes.writeUInt16BE(value);
  return bytes;
};
const u32 = (value: number): Buffer => {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt32BE(value);
  return bytes;
};
const u64 = (value: number): Buffer => {
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
};

/** Independent test-only SAPKG01 writer; it does not import the production reader or trust owner. */
export function writeSapkgTestPackage(input: {
  readonly root: string;
  readonly files?: readonly SapkgTestFile[] | undefined;
  readonly manifest?: Partial<Omit<SapkgTestManifest, 'entries'>> | undefined;
  readonly privateKey?: KeyObject | undefined;
  readonly preserveFileOrder?: boolean | undefined;
}): {
  readonly packagePath: string;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly manifest: SapkgTestManifest;
  readonly exactPolicyBytes: string;
} {
  const generated = input.privateKey === undefined ? generateKeyPairSync('ed25519') : null;
  const privateKey = input.privateKey ?? generated!.privateKey;
  const publicKey = generated?.publicKey ?? createPublicKey(privateKey);
  const migrationPlan = input.manifest?.migrationPlan ?? {
    schema: 'SAPKG_MIGRATION_PLAN_V1' as const,
    family: 'sapilume-global-v1',
    inputMin: 32,
    inputMax: 32,
    output: 32,
    steps: [],
  };
  const inputFiles = [
    ...(input.files ?? [
      {
        path: 'candidate/migration-plan.scj1',
        content: Buffer.from(canonicalJsonScj1(migrationPlan)),
        modeClass: 'REGULAR_0644' as const,
      },
      { path: 'candidate/main.mjs', content: Buffer.from('candidate'), modeClass: 'EXECUTABLE_0755' as const },
      { path: 'core/main.mjs', content: Buffer.from('core'), modeClass: 'EXECUTABLE_0755' as const },
      { path: 'ui/index.html', content: Buffer.from('<main>Sapilume</main>'), modeClass: 'REGULAR_0644' as const },
    ]),
  ];
  const files = input.preserveFileOrder ? inputFiles : inputFiles.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
  const manifest: SapkgTestManifest = {
    schema: 'SAPKG_MANIFEST_V1',
    format: 'SAPKG01',
    formatVersion: 1,
    productId: 'sapilume',
    packageId: 'package-1',
    semanticVersion: '1.0.0',
    channel: 'test',
    platform: 'darwin',
    arch: 'arm64',
    buildIdentity: 'build-1',
    buildSequence: 1,
    policyEpoch: 1,
    lifecycleStoreSchema: { min: 2, max: 3 },
    stableLauncherContract: { min: 1, max: 1 },
    databaseSchema: { family: 'sapilume-global-v1', inputMin: 32, inputMax: 32, output: 32 },
    migrationPlan,
    contentLayoutVersion: 1,
    connectorVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
    portableFormatVersions: [1],
    ownerSegmentVersions: { cognition: 1, 'data-lifecycle': 1, 'source-evidence': 1, 'user-control': 1 },
    entrypointRelative: 'core/main.mjs',
    candidateAttestationEntrypointRelative: 'candidate/main.mjs',
    uiRootRelative: 'ui',
    digestSuite: 'SHA-256',
    signatureSuite: 'Ed25519',
    signerKeyId: 'test-key',
    ...input.manifest,
    entries: files.map(({ path, content, modeClass }) => ({
      path,
      bytes: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
      modeClass,
    })),
  };
  const manifestBytes = Buffer.from(canonicalJsonScj1(manifest), 'utf8');
  const body = Buffer.concat([
    Buffer.from('SAPKG01\0', 'ascii'),
    u32(manifestBytes.length),
    manifestBytes,
    ...files.flatMap(({ path, content }) => {
      const pathBytes = Buffer.from(path, 'utf8');
      return [u16(pathBytes.length), pathBytes, u64(content.length), content];
    }),
  ]);
  const contentRoot = createHash('sha256').update(body).digest();
  const domain = Buffer.from('sapilume-package/v1', 'utf8');
  const signature = sign(null, Buffer.concat([u16(domain.length), domain, contentRoot, createHash('sha256').update(manifestBytes).digest()]), privateKey);
  const packagePath = join(input.root, 'candidate.sapkg');
  writeFileSync(packagePath, Buffer.concat([body, contentRoot, u16(signature.length), signature, Buffer.from('SAPKEND1', 'ascii')]));
  const jwk = publicKey.export({ format: 'jwk' });
  if (jwk.x === undefined) throw new Error('test Ed25519 key has no x coordinate');
  const exactPolicyBytes = canonicalJsonScj1({
    schema: 'PACKAGE_TRUST_POLICY_V1',
    policyVersion: 1,
    policyId: 'test-policy',
    mode: 'TEST_SIGNED_ISOLATED',
    policyEpoch: manifest.policyEpoch,
    productId: 'sapilume',
    allowedChannels: [manifest.channel],
    allowedPlatforms: [manifest.platform],
    allowedArches: [manifest.arch],
    keys: [{ keyId: manifest.signerKeyId, publicKey: jwk.x }],
    minimumAcceptedBuilds: [{ channel: manifest.channel, buildSequence: 0 }],
  });
  return Object.freeze({ packagePath, privateKey, publicKey, manifest, exactPolicyBytes });
}
