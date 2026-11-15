import { pureJsonCallLimits, pureJsonLimits, type QuickJsResponse, quickJsInputDigest, quickJsRequestSchema } from './quickjs-contract.js';
import { executeQuickJsGuest } from './quickjs-guest.js';

/** One request per fresh process; the builder supplies only pinned WASM bytes and the trusted exit primitive. */
export function startQuickJsChild(wasmBytes: Uint8Array, exitSuccess: () => never): void {
  let received = false;
  const deadline = setTimeout(() => process.exit(1), pureJsonLimits.childDeadlineMs);
  process.on('disconnect', () => process.exit(1));
  process.on('message', async (message: unknown) => {
    if (received) process.exit(1);
    received = true;
    const encoded = JSON.stringify(message);
    if (Buffer.byteLength(encoded) > pureJsonCallLimits('GUARD').ipcBytes) process.exit(1);
    const parsed = quickJsRequestSchema.safeParse(message);
    if (!parsed.success) process.exit(1);
    const request = parsed.data;
    if (Buffer.byteLength(encoded) > pureJsonCallLimits(request.purpose).ipcBytes) process.exit(1);
    if (quickJsInputDigest(request.purpose, request.payload.inputJson) !== request.inputDigest) process.exit(1);
    let payload: QuickJsResponse['payload'];
    try {
      payload = await executeQuickJsGuest(request, wasmBytes);
    } catch {
      payload = { kind: 'ERROR', code: 'CHILD_FAILED' };
    }
    const response: QuickJsResponse = {
      version: request.version,
      purpose: request.purpose,
      executionId: request.executionId,
      nonce: request.nonce,
      inputDigest: request.inputDigest,
      payload,
    };
    if (process.send === undefined) process.exit(1);
    process.send(response, (error) => {
      clearTimeout(deadline);
      if (error !== null) process.exit(1);
      process.disconnect?.();
      exitSuccess();
    });
  });
}
