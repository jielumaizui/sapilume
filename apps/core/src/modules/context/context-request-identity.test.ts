import { expect, it } from 'vitest';
import { contextRequestIdentity, contextQueryDigest, readContextRequestIdentity } from './context-request-identity.js';
import type { ContextRequest } from './context-contract.js';

const request: ContextRequest = {
  runId: 'run',
  exposureId: 'exposure',
  userId: 'user',
  agentRegistrationId: 'agent',
  connectorInstallationId: 'installation',
  agentSessionGeneration: 1,
  nativeSessionId: 'session',
  nativeTurnId: 'turn',
  currentCwd: '/workspace',
  taskText: '检查取消条件，不把相关当因果。',
  deadlineMs: 1000,
  signal: new AbortController().signal,
  contextPermissionGeneration: 1,
  deletionGenerationObserved: 0,
  maxItems: 20,
  outputBudgetChars: 2200,
};

it('binds complete query, native consumer, policy and dependencies without copying content, cwd or transient deadlines', () => {
  const binding = 'a'.repeat(64);
  const identity = contextRequestIdentity(request, '1', binding);
  expect(identity).not.toContain(request.taskText);
  expect(identity).not.toContain(request.currentCwd);
  expect(readContextRequestIdentity(identity)).toEqual({ queryDigest: contextQueryDigest(request.taskText, request.currentCwd), dependencyDigest: binding });
  expect(contextRequestIdentity({ ...request, deadlineMs: 2000, signal: new AbortController().signal }, '1', binding)).toBe(identity);
  for (const change of [
    { taskText: `${request.taskText}末尾纠正：不要包含取消。` },
    { currentCwd: '/other' },
    { nativeTurnId: 'other-turn' },
    { contextPermissionGeneration: 2 },
    { deletionGenerationObserved: 1 },
    { policyPayloadDigest: 'b'.repeat(64) },
    { outputBudgetChars: 256 },
  ])
    expect(contextRequestIdentity({ ...request, ...change }, '1', binding)).not.toBe(identity);
  expect(contextRequestIdentity(request, '2', binding)).not.toBe(identity);
  expect(contextRequestIdentity(request, '1', 'b'.repeat(64))).not.toBe(identity);
  expect(readContextRequestIdentity('old:request:identity')).toBeNull();
});
