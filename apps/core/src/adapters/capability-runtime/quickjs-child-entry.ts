import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { executeQuickJsGuest } from './quickjs-guest.js';
import { pureJsonLimits, quickJsRequestSchema, type QuickJsResponse } from './quickjs-contract.js';

let received = false;
const deadline = setTimeout(() => process.exit(1), pureJsonLimits.childDeadlineMs);
process.on('disconnect', () => process.exit(1));
process.on('message', async (message: unknown) => {
  if (received) process.exit(1);
  received = true;
  const encoded = JSON.stringify(message);
  if (Buffer.byteLength(encoded) > pureJsonLimits.ipcBytes) process.exit(1);
  const parsed = quickJsRequestSchema.safeParse(message);
  if (!parsed.success) process.exit(1);
  const request = parsed.data;
  if (createHash('sha256').update(request.payload.inputJson).digest('hex') !== request.inputDigest) process.exit(1);
  let payload: QuickJsResponse['payload'];
  try {
    payload = await executeQuickJsGuest(request, fileURLToPath(new URL('./quickjs.wasm', import.meta.url)));
  } catch {
    payload = { kind: 'ERROR', code: 'CHILD_FAILED' };
  }
  const response: QuickJsResponse = {
    version: request.version,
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
    process.exit(0);
  });
});
