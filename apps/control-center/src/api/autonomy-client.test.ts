import { AutonomySetupCommandSchema, AutonomySetupViewSchema } from '@sapilume/core/control-center/autonomy-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { autonomyClient } from './autonomy-client';
import { browserSessionTransport } from './transport';

const view = AutonomySetupViewSchema.parse({
  mode: 'ARRANGE_ONLY',
  revision: 0,
  programmeRevision: 0,
  envelope: null,
  effectiveDailyCalls: 0,
  usage: { day: '2026-10-03', learning: { calls: 0, reservedTokens: 0, actualTokens: 0, computeMs: 0 }, tasks: { calls: 0, actualTokens: 0, computeMs: 0 } },
});
const command = AutonomySetupCommandSchema.parse({
  commandId: '11111111-1111-4111-8111-111111111111',
  expectedRevision: 0,
  expectedProgrammeRevision: 0,
  mode: 'ARRANGE_ONLY',
  envelope: {
    version: 'autonomy-envelope-v1',
    sourceScope: { kind: 'SOURCE_SET', sourceIds: ['selected-source'] },
    agentRegistrationIds: [],
    models: [],
    capabilityLearning: false,
    useQualifiedCapabilities: false,
    automaticActivation: false,
    publicSearchAuthorization: null,
    dailyModelCalls: 4,
    dailyTokens: 1000,
    dailyComputeMs: 1000,
    dailyProactiveQuestions: 0,
  },
});
describe('autonomy browser client', () => {
  afterEach(() => vi.restoreAllMocks());
  it('forwards a cancellable read and the exact confirmed scope and CAS revisions through the existing session transport', async () => {
    const read = vi.spyOn(browserSessionTransport, 'read').mockResolvedValue(view);
    const write = vi.spyOn(browserSessionTransport, 'command').mockResolvedValue({ ...view, revision: 1, programmeRevision: 1, envelope: command.envelope });
    const controller = new AbortController();
    await expect(autonomyClient.read(controller.signal)).resolves.toEqual(view);
    expect(read).toHaveBeenCalledExactlyOnceWith(AutonomySetupViewSchema, '/api/v1/autonomy', undefined, controller.signal);
    await expect(autonomyClient.configure(command)).resolves.toMatchObject({ revision: 1, programmeRevision: 1, envelope: command.envelope });
    expect(write).toHaveBeenCalledExactlyOnceWith('/api/v1/autonomy', command);
  });
  it('rejects a malformed saved state without reporting successful configuration', async () => {
    vi.spyOn(browserSessionTransport, 'command').mockResolvedValue({ ...view, effectiveDailyCalls: 21 });
    await expect(autonomyClient.configure(command)).rejects.toThrow();
  });
});
