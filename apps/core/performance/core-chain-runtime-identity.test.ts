import { createRequire } from 'node:module';
import { agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { expect, it } from 'vitest';
import { ContextWorkerPool } from '../dist/modules/context/context-worker-pool.js';

it('measures the native built Context owner without a second Vite module instance', () => {
  const native = createRequire(import.meta.url)('../dist/modules/context/context-worker-pool.js');
  expect(ContextWorkerPool).toBe(native.ContextWorkerPool);
  const contracts = createRequire(import.meta.url)('../../../packages/contracts/dist/agent-connector-contract.js');
  expect(agentConnectorCapabilityFingerprint).toBe(contracts.agentConnectorCapabilityFingerprint);
});
