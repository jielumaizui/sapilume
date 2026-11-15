import variant from '@jitl/quickjs-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSHandle, type QuickJSSyncVariant } from 'quickjs-emscripten-core';
import { pureJsonGuestBootstrap } from './quickjs-bootstrap.js';
import {
  pureJsonCallLimits,
  pureJsonFailureSchema,
  pureJsonLimits,
  type QuickJsRequest,
  type QuickJsResponse,
  validPureJsonInput,
  validPureJsonOutput,
} from './quickjs-contract.js';

function isSyncVariant(value: unknown): value is QuickJSSyncVariant {
  return (
    value !== null &&
    typeof value === 'object' &&
    'type' in value &&
    value.type === 'sync' &&
    'importFFI' in value &&
    typeof value.importFFI === 'function' &&
    'importModuleLoader' in value &&
    typeof value.importModuleLoader === 'function'
  );
}

/** Build-time trusted JS initialization only: no WASM instance, guest context, input or generated code. */
export async function prepareQuickJsLibrary(): Promise<void> {
  const releaseVariant: unknown = variant;
  if (!isSyncVariant(releaseVariant)) throw new Error('QUICKJS_RELEASE_VARIANT_INVALID');
  await Promise.all([releaseVariant.importFFI(), releaseVariant.importModuleLoader()]);
}

export async function executeQuickJsGuest(request: QuickJsRequest, bytes: Uint8Array): Promise<QuickJsResponse['payload']> {
  const { sourceUtf8, inputJson, referenceTime, seed } = request.payload;
  const limits = pureJsonCallLimits(request.purpose);
  if (!validPureJsonInput(inputJson, request.purpose)) return { kind: 'ERROR', code: 'INVALID_INPUT' };
  if (Buffer.byteLength(sourceUtf8) > limits.codeBytes) return { kind: 'ERROR', code: 'INVALID_PROGRAM' };
  // The pinned package publishes a .d.ts with CJS interpretation under NodeNext.
  const releaseVariant: unknown = variant;
  if (!isSyncVariant(releaseVariant)) throw new Error('QUICKJS_RELEASE_VARIANT_INVALID');
  const module = await newQuickJSWASMModuleFromVariant(
    newVariant(releaseVariant, {
      wasmBinary: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    }),
  );
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(pureJsonLimits.heapBytes);
  runtime.setMaxStackSize(pureJsonLimits.stackBytes);
  let interrupted = false;
  const deadline = performance.now() + pureJsonLimits.guestDeadlineMs;
  runtime.setInterruptHandler(() => {
    interrupted = performance.now() >= deadline;
    return interrupted;
  });
  const context = runtime.newContext();
  const owned: QuickJSHandle[] = [];
  try {
    const bootstrap = context.evalCode(
      `(${pureJsonGuestBootstrap.toString()})(${JSON.stringify(inputJson)},${referenceTime},${seed},${limits.outputBytes})`,
      'trusted-bootstrap.js',
    );
    if (bootstrap.error !== undefined) {
      bootstrap.error.dispose();
      return { kind: 'ERROR', code: interrupted ? 'DEADLINE' : 'CHILD_FAILED' };
    }
    owned.push(bootstrap.value);
    const run = context.getProp(bootstrap.value, 'run');
    const classify = context.getProp(bootstrap.value, 'classify');
    owned.push(run, classify);
    const evaluateFailure = (error: QuickJSHandle): QuickJsResponse['payload'] => {
      owned.push(error);
      if (interrupted) return { kind: 'ERROR', code: 'DEADLINE' };
      const classified = context.callFunction(classify, context.undefined, error);
      if (classified.error !== undefined) {
        classified.error.dispose();
        return { kind: 'ERROR', code: interrupted ? 'DEADLINE' : 'PROGRAM_ERROR' };
      }
      owned.push(classified.value);
      const code = pureJsonFailureSchema.safeParse(context.getString(classified.value));
      return { kind: 'ERROR', code: code.success ? code.data : 'PROGRAM_ERROR' };
    };
    const program = context.evalCode(sourceUtf8, 'generated-program.js');
    if (program.error !== undefined) return evaluateFailure(program.error);
    owned.push(program.value);
    const result = context.callFunction(run, context.undefined);
    if (result.error !== undefined) return evaluateFailure(result.error);
    owned.push(result.value);
    if (interrupted) return { kind: 'ERROR', code: 'DEADLINE' };
    if (runtime.hasPendingJob()) return { kind: 'ERROR', code: 'INVALID_OUTPUT' };
    const encoded = context.getString(result.value);
    const decoded: unknown = JSON.parse(encoded);
    if (decoded === null || typeof decoded !== 'object') return { kind: 'ERROR', code: 'INVALID_OUTPUT' };
    if ('code' in decoded) {
      const code = pureJsonFailureSchema.safeParse(decoded.code);
      return { kind: 'ERROR', code: code.success ? code.data : 'PROGRAM_ERROR' };
    }
    if (!('outputJson' in decoded) || typeof decoded.outputJson !== 'string' || !validPureJsonOutput(decoded.outputJson, request.purpose)) {
      return { kind: 'ERROR', code: 'INVALID_OUTPUT' };
    }
    JSON.parse(decoded.outputJson);
    return { kind: 'RESULT', outputJson: decoded.outputJson };
  } finally {
    for (const handle of owned.reverse()) handle.dispose();
    context.dispose();
    runtime.dispose();
  }
}
