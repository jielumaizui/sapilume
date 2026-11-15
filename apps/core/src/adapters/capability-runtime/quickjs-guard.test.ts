import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runBoundedChildProcess } from '../../composition/bounded-child-process.js';
import { capabilityRuntimeEntrypoint } from '../../composition/paths.js';
import { applicabilityGuardLimits, CAPABILITY_APPLICABILITY_GUARD_CONTRACT } from '../../modules/action/applicability-guard-contract.js';
import { syntheticEurGuardCases, syntheticEurGuardSource } from '../../test-support/capability-eur-guard-fixture.js';
import { pureJsonCallLimits, pureJsonLimits, quickJsChildV8Flags, quickJsInputDigest, quickJsResponseSchema, validPureJsonInput } from './quickjs-contract.js';
import { capabilityRuntimePlatformSupported, QuickJsCapabilityRuntime } from './quickjs-runtime.js';

const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), 'sapilume-quickjs-fence-')));
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));
const context = {
  contract: CAPABILITY_APPLICABILITY_GUARD_CONTRACT,
  revisionDigest: 'a'.repeat(64),
  currentCutDigest: 'b'.repeat(64),
  invocationOffset: 0,
  phase: 'INITIAL',
} as const;
const encode = (input: unknown, observations: unknown = []) => JSON.stringify({ input, observations, context });
const applicable = 'function transform() { return {verdict:"APPLICABLE",reasonCode:"TESTED_INPUT"}; }';
const call = (inputJson: string, sourceUtf8 = applicable) => ({
  purpose: 'GUARD' as const,
  executionId: randomUUID(),
  inputJson,
  sourceUtf8,
  referenceTime: 0,
  seed: 1,
});

it('preserves COMPUTE limits and separately bounds both guard components and the single extra envelope level', () => {
  expect(pureJsonCallLimits('COMPUTE')).toEqual(pureJsonLimits);
  expect(pureJsonCallLimits('COMPUTE')).toMatchObject({ inputBytes: 1048576, outputBytes: 1048576, ipcBytes: 2097152 });
  let deep: unknown = 1;
  for (let index = 0; index < 32; index += 1) deep = { value: deep };
  expect(validPureJsonInput(encode(deep), 'GUARD')).toBe(true);
  expect(validPureJsonInput(encode({ value: deep }), 'GUARD')).toBe(false);
  expect(validPureJsonInput(encode(deep))).toBe(false);
  for (const value of ['x'.repeat(1048575), Array(10001).fill(0), Object.fromEntries(Array.from({ length: 1025 }, (_, index) => [`k${index}`, 0]))]) {
    expect(validPureJsonInput(encode(value), 'GUARD')).toBe(false);
    expect(validPureJsonInput(encode({}, value), 'GUARD')).toBe(false);
  }
  expect(validPureJsonInput(encode('x'.repeat(1048574)), 'GUARD')).toBe(true);
  expect(validPureJsonInput(JSON.stringify({ input: {}, observations: [], context: { ...context, arbitrary: 'metadata' } }), 'GUARD')).toBe(false);
  expect(validPureJsonInput(JSON.stringify({ input: {}, observations: [], context, extra: true }), 'GUARD')).toBe(false);
  expect(validPureJsonInput(encode({}) + ' '.repeat(applicabilityGuardLimits.envelopeBytes), 'GUARD')).toBe(false);
  expect(quickJsInputDigest('GUARD', '{}')).not.toBe(quickJsInputDigest('COMPUTE', '{}'));
});

describe.runIf(capabilityRuntimePlatformSupported)('actual GUARD QuickJS child', () => {
  it.each(syntheticEurGuardCases)('preserves the original prose case: %s', async (_name, quote, verdict, reasonCode) => {
    const runtime = new QuickJsCapabilityRuntime(fixtureRoot);
    try {
      const result = await runtime.execute(call(encode({ evidence: [{ alias: 'e0', role: 'USER', quote }] }), syntheticEurGuardSource));
      expect(result.status).toBe('COMPLETED');
      if (result.status !== 'COMPLETED') throw new Error(result.code);
      expect(JSON.parse(result.outputJson)).toEqual({ verdict, reasonCode });
      expect(result.resources.samples).toBeGreaterThan(0);
    } finally {
      await runtime.quiesce();
    }
  });

  it('carries both maximum escaped components through the actual six-MiB IPC envelope', async () => {
    const component = '"'.repeat((1048576 - 2) / 2);
    expect(Buffer.byteLength(JSON.stringify(component))).toBe(1048576);
    const inputJson = encode(component, component);
    expect(Buffer.byteLength(inputJson)).toBeGreaterThan(2 * 1024 * 1024);
    expect(validPureJsonInput(inputJson, 'GUARD')).toBe(true);
    const runtime = new QuickJsCapabilityRuntime(fixtureRoot);
    try {
      const result = await runtime.execute(
        call(
          inputJson,
          'function transform(e) { return {verdict:e.input.length===524287&&e.observations.length===524287?' +
            '"APPLICABLE":"UNKNOWN",reasonCode:"BOTH_EXACT_COMPONENTS"}; }',
        ),
      );
      expect(result).toMatchObject({ status: 'COMPLETED', outputJson: '{"verdict":"APPLICABLE","reasonCode":"BOTH_EXACT_COMPONENTS"}' });
      expect(await runtime.execute({ ...call(inputJson), purpose: 'COMPUTE' })).toMatchObject({ status: 'FAILED', code: 'INVALID_INPUT', elapsedMs: 0 });
    } finally {
      await runtime.quiesce();
    }
  });

  it.each([
    'return {verdict:"APPLICABLE",reasonCode:"lowercase"}',
    'return {verdict:"UNKNOWN",reasonCode:"含原文"}',
    'return {verdict:"APPLICABLE",reasonCode:"A".repeat(65)}',
    'return {verdict:"APPLICABLE",reasonCode:"OK",extra:true}',
    'return {verdict:"APPLICABLE"}',
    'return "x".repeat(4097)',
    'return {get verdict(){while(true){}},reasonCode:"OK"}',
  ])('rejects an invalid guard result in the real guest: %s', async (body) => {
    const runtime = new QuickJsCapabilityRuntime(fixtureRoot);
    try {
      expect(await runtime.execute(call(encode({}), `function transform(){${body}}`))).toMatchObject({ status: 'FAILED', code: 'INVALID_OUTPUT' });
    } finally {
      await runtime.quiesce();
    }
  });

  it('rejects a purpose change after digest binding in the real child', async () => {
    const inputJson = encode({});
    const request = {
      version: 'CAPABILITY_IPC_V2',
      purpose: 'GUARD',
      executionId: randomUUID(),
      nonce: 'c'.repeat(64),
      inputDigest: quickJsInputDigest('COMPUTE', inputJson),
      payload: { kind: 'EXECUTE', sourceUtf8: applicable, inputJson, referenceTime: 0, seed: 1 },
    };
    const run = (inputDigest: string) =>
      runBoundedChildProcess({
        command: process.execPath,
        arguments: [...quickJsChildV8Flags, `--snapshot-blob=${capabilityRuntimeEntrypoint}`, capabilityRuntimeEntrypoint],
        cwd: dirname(capabilityRuntimeEntrypoint),
        environment: {},
        stdin: null,
        deadlineMs: 5000,
        stdoutLimitBytes: 16384,
        stderrLimitBytes: 16384,
        terminationConfirmationMs: 500,
        transport: {
          kind: 'NODE_IPC',
          request: { ...request, inputDigest },
          cumulativeLimitBytes: applicabilityGuardLimits.ipcBytes,
          acceptResponse: (message) => quickJsResponseSchema.safeParse(message).success,
        },
      });
    const control = await run(quickJsInputDigest('GUARD', inputJson));
    expect(control).toMatchObject({ status: 'COMPLETED', exitCode: 0, signal: null });
    if (control.status !== 'COMPLETED') throw new Error('valid purpose control failed');
    expect(control.stderr.toString()).toBe('');
    expect(quickJsResponseSchema.parse(control.ipcResponse)).toMatchObject({ purpose: 'GUARD', payload: { kind: 'RESULT' } });
    const result = await run(request.inputDigest);
    expect(result).toMatchObject({ status: 'IPC_FAILED', terminationConfirmed: true });
  });
});
