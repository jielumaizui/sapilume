import { expect, it, vi } from 'vitest';
import { BrowserSessionTransport } from './transport';
import { WorkshopClient } from './workshop-client';
import { cognitionCommandPayload } from './cognition-command-resume';

it('checks cancellation inside the real per-cognition queue and keeps accepted work and later commands intact', async () => {
  const transport = new BrowserSessionTransport();
  let finish!: (receipt: unknown) => void;
  const original = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  const receipt = {
    outcome: 'FINAL',
    operationId: 'operation-1',
    commandId: 'command-1',
    finalResult: 'SAVED',
    cognitionId: 'cognition-1',
    detailCode: null,
    userAction: null,
  };
  const send = vi.spyOn(transport, 'command').mockReturnValueOnce(original).mockResolvedValue(receipt);
  const client = new WorkshopClient(transport);
  const payload = cognitionCommandPayload({
    action: 'CORRECT',
    commandText: 'Frozen correction',
    cognitionId: 'cognition-1',
    expectedRevisionId: 'revision-1',
    idempotencyKey: 'original-key',
    sessionId: 'session-1',
    useForEvolution: true,
  });
  const first = client.submitCognitionCommand(payload);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const lifetime = new AbortController();
  const queued = client.submitCognitionCommand(payload, lifetime.signal);
  const rejection = expect(queued).rejects.toMatchObject({ name: 'AbortError' });
  lifetime.abort();
  finish(receipt);
  await expect(first).resolves.toEqual(receipt);
  await rejection;
  expect(send).toHaveBeenCalledTimes(1);
  await expect(client.submitCognitionCommand({ ...payload, idempotencyKey: 'next-explicit-key' })).resolves.toEqual(receipt);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0]![1]).toMatchObject({ expectedRevisionId: 'revision-1', useForEvolution: true, idempotencyKey: 'original-key' });
});
