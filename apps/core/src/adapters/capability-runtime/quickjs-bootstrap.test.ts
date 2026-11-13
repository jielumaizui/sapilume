import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import variant from '@jitl/quickjs-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSSyncVariant } from 'quickjs-emscripten-core';
import { expect, it } from 'vitest';
import { pureJsonGuestBootstrap } from './quickjs-bootstrap.js';

it('rejects an oversized serialization inside the actual guest before returning it to the host', async () => {
  const bytes = await readFile(createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm'));
  const module = await newQuickJSWASMModuleFromVariant(
    newVariant(variant as unknown as QuickJSSyncVariant, {
      wasmBinary: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    }),
  );
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(64 * 1024 * 1024);
  const context = runtime.newContext();
  try {
    const reply = context.evalCode(
      `const boundary = (${pureJsonGuestBootstrap.toString()})('{}',1,1,1048576); function transform(){return 'x'.repeat(1048577)}; boundary.run()`,
    );
    try {
      if (reply.error !== undefined) throw new Error('Trusted serialization failed');
      expect(JSON.parse(context.getString(reply.value))).toEqual({ code: 'INVALID_OUTPUT' });
    } finally {
      if (reply.error !== undefined) reply.error.dispose();
      else reply.value.dispose();
    }
  } finally {
    context.dispose();
    runtime.dispose();
  }
});
