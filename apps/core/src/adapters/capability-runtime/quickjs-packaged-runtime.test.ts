import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runBoundedChildProcess } from '../../composition/bounded-child-process.js';
import { corePackageDir, repoRootDir } from '../../composition/paths.js';
import { quickJsResponseSchema, type QuickJsRequest } from './quickjs-contract.js';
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

  it('runs copied bundled child and pinned WASM without source cwd or node_modules', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-quickjs-offline-'));
    try {
      const packaged = join(corePackageDir, 'dist', 'development-executable');
      for (const name of ['quickjs-child-entry.js', 'quickjs.wasm']) copyFileSync(join(packaged, 'core', 'capability-runtime', name), join(root, name));
      copyFileSync(join(packaged, 'package.json'), join(root, 'package.json'));
      const wasm = readFileSync(join(root, 'quickjs.wasm'));
      expect(createHash('sha256').update(wasm).digest('hex')).toBe(
        createHash('sha256')
          .update(readFileSync(join(corePackageDir, 'dist', 'adapters', 'capability-runtime', 'quickjs.wasm')))
          .digest('hex'),
      );
      const request: QuickJsRequest = {
        version: 'CAPABILITY_IPC_V1',
        executionId: randomUUID(),
        nonce: 'a'.repeat(64),
        inputDigest: createHash('sha256').update('{"value":7}').digest('hex'),
        payload: { kind: 'EXECUTE', sourceUtf8: 'function transform(x){return {value:x.value*3};}', inputJson: '{"value":7}', referenceTime: 0, seed: 1 },
      };
      const result = await runBoundedChildProcess({
        command: process.execPath,
        arguments: ['--stack-size=4096', join(root, 'quickjs-child-entry.js')],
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
          cumulativeLimitBytes: 2 * 1024 * 1024,
          acceptResponse: (value) => quickJsResponseSchema.safeParse(value).success,
        },
      });
      expect(result).toMatchObject({ status: 'COMPLETED', exitCode: 0, signal: null });
      if (result.status !== 'COMPLETED') throw new Error('packaged runtime failed');
      expect(quickJsResponseSchema.parse(result.ipcResponse)).toMatchObject({
        executionId: request.executionId,
        nonce: request.nonce,
        inputDigest: request.inputDigest,
        payload: { kind: 'RESULT', outputJson: '{"value":21}' },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
