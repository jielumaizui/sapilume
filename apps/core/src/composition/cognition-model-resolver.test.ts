import { describe, expect, it, vi } from 'vitest';
import type { CognitionModelPort } from '../modules/cognition/cognition-model-port.js';
import { freezeModelDestination, type CognitionModelProfile } from '../modules/user-control/user-control-contract.js';
import { modelDestinationFingerprint } from '../support/model-destination-fingerprint.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import { createCognitionModelPreviewResolver, createCognitionModelResolver } from './cognition-model-resolver.js';

const destinationA = freezeModelDestination('https://a.example/v1/chat/completions')!;
const destinationB = freezeModelDestination('https://b.example/v1/chat/completions')!;
const adapter = {} as CognitionModelPort;

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function profile(input: {
  id: string;
  destination: typeof destinationA;
  state: CognitionModelProfile['state'];
  generation?: number;
  capability?: string;
}): CognitionModelProfile {
  return {
    profileId: input.id,
    role: 'LLM',
    adapterKind: 'OPENAI_COMPATIBLE',
    endpointUrl: `https://${input.id}.example/v1/chat/completions`,
    modelId: `model-${input.id}`,
    destination: input.destination,
    credentialRef: `credential-${input.id}`,
    credentialFingerprint: `sha256:${'e'.repeat(64)}`,
    limits: { kind: 'LLM', inputBudgetTokens: 4096, outputBudgetTokens: 1024, timeoutMs: 30_000 },
    capabilityFingerprint: input.capability ?? `sha256:${input.id.repeat(64).slice(0, 64)}`,
    state: input.state,
    generation: input.generation ?? 1,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

describe('Cognition exact model resolver', () => {
  it.each(['protocol', 'output'] as const)('refuses %s drift while resolving the credential', async (change) => {
    const original = profile({ id: 'a', destination: destinationA, state: 'active' });
    let current = original;
    const credential = deferred<string | null>();
    const adapterFor = vi.fn(() => adapter);
    const resolver = createCognitionModelResolver({ profiles: () => [current], readCredential: () => credential.promise, adapterFor });
    const pending = resolver(null);
    current =
      change === 'protocol'
        ? { ...original, adapterKind: 'ANTHROPIC_MESSAGES' }
        : { ...original, limits: { kind: 'LLM', inputBudgetTokens: 4096, outputBudgetTokens: 1024, timeoutMs: 30000, structuredOutput: 'json_object' } };
    credential.resolve('fixture-secret');
    expect(await pending).toBeNull();
    expect(adapterFor).not.toHaveBeenCalled();
  });

  it('resolves only the exact verified preview B while production stays on active A', async () => {
    const a = profile({ id: 'a', destination: destinationA, state: 'active' });
    const b = profile({ id: 'b', destination: destinationB, state: 'verified' });
    let profiles = [a, b];
    const dependencies = { profiles: () => profiles, readCredential: async () => 'secret', adapterFor: () => adapter };
    const production = createCognitionModelResolver(dependencies);
    const preview = createCognitionModelPreviewResolver(dependencies);
    expect((await production(null))?.profileId).toBe('a');
    expect((await preview({ profileId: 'b', generation: 1 }))?.profileId).toBe('b');
    expect(await preview({ profileId: 'b', generation: 2 })).toBeNull();
    profiles = [a, { ...b, state: 'candidate' }];
    expect(await preview({ profileId: 'b', generation: 1 })).toBeNull();
    expect((await production(null))?.profileId).toBe('a');
  });

  it
    .skipIf(process.platform !== 'win32')
    .each(
      (['initial', 'frozen'] as const).flatMap((entry) =>
        (['unchanged', 'retired', 'generation', 'credential', 'destination', 'missing', 'failure'] as const).map((change) => [entry, change] as const),
      ),
    )('rechecks the selected profile after credential settlement (%s, %s)', async (entry, change) => {
    const a = profile({ id: 'a', destination: destinationA, state: 'active' });
    let current = a;
    const credential = deferred<string | null>();
    const readCredential = vi.fn(() => credential.promise);
    const adapterFor = vi.fn(() => adapter);
    const resolver = createCognitionModelResolver({ profiles: () => [current], readCredential, adapterFor });
    const snapshot = {
      contractVersion: 2 as const,
      permissionId: 'grant-a',
      permissionGeneration: 1,
      permissionScope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: a.profileId,
        profileGeneration: a.generation,
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_INTERPRETATION',
        destinationFingerprint: modelDestinationFingerprint(a.destination),
      }),
      modelRole: 'LLM' as const,
      modelPurpose: 'COGNITION_INTERPRETATION' as const,
      providerId: a.profileId,
      profileGeneration: a.generation,
      processingLocation: 'REMOTE' as const,
      destinationFingerprint: modelDestinationFingerprint(a.destination),
      capabilityFingerprint: a.capabilityFingerprint!,
    };
    const pending = resolver(entry === 'initial' ? null : snapshot);
    expect(readCredential).toHaveBeenCalledWith(a.credentialRef);
    if (change === 'retired') current = { ...a, state: 'retired' };
    if (change === 'generation') current = { ...a, generation: a.generation + 1 };
    if (change === 'credential') current = { ...a, credentialRef: 'new-credential' };
    if (change === 'destination') current = { ...a, destination: destinationB };
    if (change === 'failure') {
      const failure = new Error('controlled credential read failure');
      credential.reject(failure);
      await expect(pending).rejects.toBe(failure);
      expect(adapterFor).not.toHaveBeenCalled();
      return;
    }
    credential.resolve(change === 'missing' ? null : 'isolated-test-secret');
    if (change === 'unchanged') {
      expect(await pending).toMatchObject({ profileId: a.profileId, profileGeneration: a.generation });
      expect(adapterFor).toHaveBeenCalledTimes(1);
    } else {
      expect(await pending).toBeNull();
      expect(adapterFor).not.toHaveBeenCalled();
    }
  });

  it('never substitutes the later active B for the frozen A snapshot', async () => {
    const a = profile({ id: 'a', destination: destinationA, state: 'active' });
    const b = profile({ id: 'b', destination: destinationB, state: 'candidate' });
    let profiles = [a, b];
    const adapterFor = vi.fn(() => adapter);
    const resolver = createCognitionModelResolver({
      profiles: () => profiles,
      readCredential: async () => 'secret',
      adapterFor,
    });

    const frozen = await resolver(null);
    expect(frozen?.profileId).toBe('a');
    const snapshot = {
      contractVersion: 2 as const,
      permissionId: 'grant-a',
      permissionGeneration: 1,
      permissionScope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: 'a',
        profileGeneration: 1,
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_INTERPRETATION',
        destinationFingerprint: modelDestinationFingerprint(destinationA),
      }),
      modelRole: 'LLM' as const,
      modelPurpose: 'COGNITION_INTERPRETATION' as const,
      providerId: 'a',
      profileGeneration: 1,
      processingLocation: 'REMOTE' as const,
      destinationFingerprint: modelDestinationFingerprint(destinationA),
      capabilityFingerprint: a.capabilityFingerprint!,
    };

    profiles = [
      { ...a, state: 'retired' },
      { ...b, state: 'active' },
    ];
    expect(await resolver(snapshot)).toBeNull();
    expect(adapterFor).toHaveBeenCalledTimes(1);
    expect(adapterFor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        endpointUrl: a.endpointUrl,
      }),
    );
    expect((await resolver(null))?.profileId).toBe('b');
    expect(adapterFor).toHaveBeenCalledTimes(2);
    expect(adapterFor).toHaveBeenLastCalledWith(
      expect.objectContaining({
        endpointUrl: b.endpointUrl,
      }),
    );
  });

  it('rejects generation, destination, capability, credential and legacy LOCAL drift', async () => {
    const a = profile({ id: 'a', destination: destinationA, state: 'active' });
    const resolver = createCognitionModelResolver({
      profiles: () => [a],
      readCredential: async () => null,
      adapterFor: () => adapter,
    });
    const base = {
      contractVersion: 2 as const,
      permissionId: 'grant-a',
      permissionGeneration: 1,
      permissionScope: exactDataUseScope({
        processingLocation: 'REMOTE',
        provider: 'a',
        profileGeneration: 1,
        modelRole: 'LLM',
        modelPurpose: 'COGNITION_INTERPRETATION',
        destinationFingerprint: modelDestinationFingerprint(destinationA),
      }),
      modelRole: 'LLM' as const,
      modelPurpose: 'COGNITION_INTERPRETATION' as const,
      providerId: 'a',
      profileGeneration: 1,
      processingLocation: 'REMOTE' as const,
      destinationFingerprint: modelDestinationFingerprint(destinationA),
      capabilityFingerprint: a.capabilityFingerprint!,
    };
    expect(await resolver({ ...base, profileGeneration: 2 })).toBeNull();
    expect(await resolver({ ...base, destinationFingerprint: modelDestinationFingerprint(destinationB) })).toBeNull();
    expect(await resolver({ ...base, capabilityFingerprint: `sha256:${'f'.repeat(64)}` })).toBeNull();
    expect(await resolver(base)).toBeNull();
    expect(
      await resolver({
        generation: 1,
        matchedPermissionIds: ['grant-a'],
        providerId: 'a',
        profileGeneration: 1,
        processingLocation: 'REMOTE',
        destinationFingerprint: modelDestinationFingerprint(destinationA),
        capabilityFingerprint: a.capabilityFingerprint!,
      }),
    ).toBeNull();
    expect(
      await resolver({
        generation: 1,
        matchedPermissionIds: ['grant-local'],
        providerId: 'legacy-local',
        profileGeneration: 1,
        processingLocation: 'LOCAL',
      }),
    ).toBeNull();
  });
});
