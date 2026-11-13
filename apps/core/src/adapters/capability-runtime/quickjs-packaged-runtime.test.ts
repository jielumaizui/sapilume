import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runBoundedChildProcess } from '../../composition/bounded-child-process.js';
import { corePackageDir, repoRootDir } from '../../composition/paths.js';
import { CAPABILITY_APPLICABILITY_GUARD_CONTRACT } from '../../modules/action/applicability-guard-contract.js';
import { type QuickJsRequest, quickJsChildV8Flags, quickJsInputDigest, quickJsResponseSchema } from './quickjs-contract.js';
import { capabilityRuntimePlatformSupported } from './quickjs-runtime.js';

describe.runIf(capabilityRuntimePlatformSupported)('offline packaged QuickJS resources', () => {
  beforeAll(async () => {
    const build = await runBoundedChildProcess({
      command: process.execPath,
      arguments: [join(repoRootDir, 'scripts', 'build-development-executable-generation.mjs')],
      cwd: repoRootDir,
      environment: {},
      stdin: null,
      deadlineMs: 30_000,
      stdoutLimitBytes: 1024 * 1024,
      stderrLimitBytes: 1024 * 1024,
      terminationConfirmationMs: 1000,
    });
    expect(build).toMatchObject({ status: 'COMPLETED', exitCode: 0 });
  }, 35_000);

  it.each(['COMPUTE', 'GUARD'] as const)('runs copied snapshot %s child and pinned assets without source cwd or node_modules', async (purpose) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-quickjs-offline-'));
    try {
      const packaged = join(corePackageDir, 'dist', 'development-executable');
      for (const name of ['quickjs-child-entry.blob', 'quickjs-child-entry.cjs', 'quickjs-child-entry.cjs.map', 'capability_exit.node']) {
        copyFileSync(join(packaged, 'core', 'capability-runtime', name), join(root, name));
        expect(
          createHash('sha256')
            .update(readFileSync(join(root, name)))
            .digest('hex'),
        ).toBe(
          createHash('sha256')
            .update(readFileSync(join(corePackageDir, 'dist', 'adapters', 'capability-runtime', name)))
            .digest('hex'),
        );
      }
      copyFileSync(join(packaged, 'package.json'), join(root, 'package.json'));
      const inputJson =
        purpose === 'COMPUTE'
          ? '{"value":7}'
          : JSON.stringify({
              input: { value: 7 },
              observations: [],
              context: {
                contract: CAPABILITY_APPLICABILITY_GUARD_CONTRACT,
                revisionDigest: 'a'.repeat(64),
                currentCutDigest: 'b'.repeat(64),
                invocationOffset: 0,
                phase: 'INITIAL',
              },
            });
      const sourceUtf8 =
        purpose === 'COMPUTE'
          ? 'function transform(x){return {value:x.value*3};}'
          : 'function transform(x){return {verdict:x.input.value===7?"APPLICABLE":"NOT_APPLICABLE",reasonCode:"PACKAGED_INPUT"};}';
      const request: QuickJsRequest = {
        version: 'CAPABILITY_IPC_V2',
        purpose,
        executionId: randomUUID(),
        nonce: 'a'.repeat(64),
        inputDigest: quickJsInputDigest(purpose, inputJson),
        payload: { kind: 'EXECUTE', sourceUtf8, inputJson, referenceTime: 0, seed: 1 },
      };
      const result = await runBoundedChildProcess({
        command: process.execPath,
        arguments: [...quickJsChildV8Flags, `--snapshot-blob=${join(root, 'quickjs-child-entry.blob')}`, join(root, 'quickjs-child-entry.blob')],
        cwd: '/',
        environment: { TZ: 'UTC' },
        stdin: null,
        deadlineMs: 5000,
        stdoutLimitBytes: 16384,
        stderrLimitBytes: 16384,
        terminationConfirmationMs: 500,
        transport: {
          kind: 'NODE_IPC',
          request,
          cumulativeLimitBytes: (purpose === 'COMPUTE' ? 2 : 6) * 1024 * 1024,
          acceptResponse: (value) => quickJsResponseSchema.safeParse(value).success,
        },
      });
      expect(result).toMatchObject({ status: 'COMPLETED', exitCode: 0, signal: null });
      if (result.status !== 'COMPLETED') throw new Error('packaged runtime failed');
      expect(quickJsResponseSchema.parse(result.ipcResponse)).toMatchObject({
        executionId: request.executionId,
        purpose,
        nonce: request.nonce,
        inputDigest: request.inputDigest,
        payload: { kind: 'RESULT', outputJson: purpose === 'COMPUTE' ? '{"value":21}' : '{"verdict":"APPLICABLE","reasonCode":"PACKAGED_INPUT"}' },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
