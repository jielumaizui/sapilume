import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { boundedChildProcessUnconfirmedPids } from '../../composition/bounded-child-process.js';
import { pureJsonLimits, validPureJsonInput } from './quickjs-contract.js';
import { capabilityRuntimePlatformSupported, QuickJsCapabilityRuntime } from './quickjs-runtime.js';

const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), 'sapilume-quickjs-fence-')));
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));
function input(sourceUtf8: string, inputJson = '{}') {
  return { purpose: 'COMPUTE' as const, executionId: randomUUID(), sourceUtf8, inputJson, referenceTime: 1_700_000_000_000, seed: 41 };
}
const runtime = new QuickJsCapabilityRuntime(fixtureRoot);

describe.runIf(capabilityRuntimePlatformSupported)('JSON_PURE_V1 real QuickJS child', () => {
  it('computes nested typed JSON and repeats fixed clock/random deterministically', async () => {
    const programme = input(
      `function transform(input) { return {total:input.values.reduce((a,b)=>a+b,0), clock:[Date.now(),+new Date(),new
      Date().constructor.now()], random:[Math.random(),Math.random()], rows:[input.values]}; }`,
      '{"values":[1,2,3]}',
    );
    const first = await runtime.execute(programme);
    const second = await runtime.execute({ ...programme, executionId: randomUUID() });
    expect(first.status).toBe('COMPLETED');
    expect(second.status).toBe('COMPLETED');
    if (first.status !== 'COMPLETED' || second.status !== 'COMPLETED') throw new Error('computation failed');
    expect(JSON.parse(first.outputJson)).toMatchObject({
      total: 6,
      clock: [programme.referenceTime, programme.referenceTime, programme.referenceTime],
      rows: [[1, 2, 3]],
    });
    expect(first.outputJson).toBe(second.outputJson);
    expect(first.resources.sampleIntervalMs).toBe(100);
    expect(first.resources.samples).toBeGreaterThan(0);
    expect(first.resources.peakRssBytes).toBeGreaterThan(0);
  });

  it('exposes no process, IO, module loader, callback or network capability', async () => {
    const result = await runtime.execute(
      input(
        'function transform() { return [typeof process,typeof require,typeof fetch,typeof console,typeof setTimeout,typeof URL,typeof sqlite,typeof host]; }',
      ),
    );
    expect(result).toMatchObject({ status: 'COMPLETED', outputJson: JSON.stringify(Array(8).fill('undefined')) });
    expect(await runtime.execute(input('import fs from "node:fs"; function transform() { return fs; }'))).toMatchObject({
      status: 'FAILED',
      code: 'PROGRAM_ERROR',
    });
  });

  it.each([
    ['accessor', 'return {get value() {while(true) {}}};'],
    ['function', 'return {value:function(){}};'],
    ['symbol value', 'return {value:Symbol()};'],
    ['symbol key', 'return {[Symbol()]:1};'],
    ['BigInt', 'return {value:1n};'],
    ['cycle', 'const x={}; x.self=x; return x;'],
    ['Promise', 'return Promise.resolve({value:1});'],
    ['pending asynchronous job', 'Promise.resolve().then(()=>{while(true){}}); return {value:1};'],
    ['NaN', 'return {value:NaN};'],
    ['Infinity', 'return {value:Infinity};'],
    ['custom prototype', 'return Object.create({inherited:1});'],
    ['Date', 'return new Date();'],
    ['toJSON', 'return {toJSON(){while(true){}}, value:1};'],
    ['array accessor', 'const a=[1]; Object.defineProperty(a,"0",{get(){while(true){}}}); return a;'],
    ['sparse array', 'return new Array(3);'],
    ['oversize array', 'return new Array(10001).fill(1);'],
    ['oversize keys', 'const o={}; for(let i=0;i<1025;i++)o[i]=i; return o;'],
    ['oversize string', 'return "x".repeat(1048577);'],
    ['oversize UTF8', 'return "汉".repeat(400000);'],
  ])('rejects %s without invoking output getters or toJSON', async (_name, body) => {
    expect(await runtime.execute(input(`function transform() {${body}}`))).toMatchObject({ status: 'FAILED', code: 'INVALID_OUTPUT' });
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  });

  it('retains trusted validation after global constructor/serializer replacement', async () => {
    const result = await runtime.execute(
      input(
        'function transform() {Object={getOwnPropertyDescriptor(){return {value:1}}}; JSON={stringify(){return "fake"}}; ' +
          'Number={isSafeInteger(){return true}}; Set=function(){return {has(){return false},add(){},delete(){}}}; globalThis={}; return {value:3};}',
      ),
    );
    expect(result).toMatchObject({ status: 'COMPLETED', outputJson: '{"value":3}' });
  });

  it('allows shared values but rejects actual cycles and deep output', async () => {
    expect(await runtime.execute(input('function transform() { const row={value:3}; return [row,row]; }'))).toMatchObject({
      status: 'COMPLETED',
      outputJson: '[{"value":3},{"value":3}]',
    });
    expect(await runtime.execute(input('function transform() {let value={};for(let i=0;i<33;i++)value={value};return value;}'))).toMatchObject({
      status: 'FAILED',
      code: 'INVALID_OUTPUT',
    });
  });

  it.each([
    ['const transform = () => 1;', 'INVALID_PROGRAM'],
    ['function transform() {throw new Error("boom");}', 'PROGRAM_ERROR'],
    // A single allocation reaches the 64 MiB guest limit without racing the independent 256 MiB child RSS guard.
    ['function transform() {return new ArrayBuffer(64 * 1024 * 1024);}', 'OUT_OF_MEMORY'],
    ['const memory = new ArrayBuffer(64 * 1024 * 1024); function transform(){return memory;}', 'OUT_OF_MEMORY'],
    ['function transform() {function again(){return again()} return again();}', 'STACK_OVERFLOW'],
    ['function transform() {while(true) {}}', 'DEADLINE'],
  ])(
    'maps %s to %s',
    async (source, code) => {
      expect(await runtime.execute(input(source)), code).toMatchObject({ status: 'FAILED', code });
    },
    15_000,
  );

  it('interrupts guest work within its two-second deadline before the parent hard stop', async () => {
    const result = await runtime.execute(input('function transform(){while(true){}}'));
    expect(result).toMatchObject({ status: 'FAILED', code: 'DEADLINE' });
    expect(result.elapsedMs).toBeLessThan(3500);
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  }, 10_000);

  it('caps inputs before spawning and does not grow the runtime budget', async () => {
    for (const inputJson of ['{', '1e999', JSON.stringify(Array(10_001).fill(0)), '"' + 'x'.repeat(pureJsonLimits.inputBytes) + '"']) {
      expect(await runtime.execute(input('function transform(x){return x;}', inputJson))).toMatchObject({
        status: 'FAILED',
        code: 'INVALID_INPUT',
        elapsedMs: 0,
      });
    }
    expect(await runtime.execute(input(' '.repeat(pureJsonLimits.codeBytes + 1)))).toMatchObject({ status: 'FAILED', code: 'INVALID_PROGRAM', elapsedMs: 0 });
    let deep: unknown = 1;
    for (let i = 0; i < 33; i += 1) deep = { deep };
    expect(validPureJsonInput(JSON.stringify(deep))).toBe(false);
  });

  it('owns one child, cancels in flight and quiesces before admitting any further work', async () => {
    const isolated = new QuickJsCapabilityRuntime(fixtureRoot);
    const controller = new AbortController();
    const pending = isolated.execute({ ...input('function transform(){while(true){}}'), signal: controller.signal });
    expect(await isolated.execute(input('function transform(){return 1;}'))).toMatchObject({ status: 'FAILED', code: 'RUNTIME_BUSY' });
    controller.abort();
    expect(await pending).toMatchObject({ status: 'FAILED', code: 'CANCELLED' });
    const quiescing = isolated.execute(input('function transform(){while(true){}}'));
    await isolated.quiesce();
    expect(await quiescing).toMatchObject({ status: 'FAILED', code: 'CANCELLED' });
    expect(await isolated.execute(input('function transform(){return 1;}'))).toMatchObject({ status: 'FAILED', code: 'CANCELLED' });
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  });
});
