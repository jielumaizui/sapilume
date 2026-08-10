import { describe, expect, it, vi } from 'vitest';
import type { UserControlState } from './user-control-contract.js';
import {
  UserControl,
  type UserControlRepository,
} from './user-control.js';

function repositoryFor(state: UserControlState): UserControlRepository {
  return {
    getOrCreate: () => state,
    chooseLocale: vi.fn(() => false),
    transitionOnboarding: vi.fn(() => false),
    completeOnboarding: vi.fn(() => false),
    listAgentConnections: vi.fn(() => []),
    findAgentConnection: vi.fn(() => null),
    getAgentConnection: vi.fn(() => null),
    insertAgentRegistration: vi.fn(() => {
      throw new Error('unexpected insertAgentRegistration');
    }),
    setAgentConnectionPreference: vi.fn(() => false),
    insertLocalAgentBinding: vi.fn(() => {
      throw new Error('unexpected insertLocalAgentBinding');
    }),
    findActiveLocalAgentBinding: vi.fn(() => null),
    getLocalAgentBinding: vi.fn(() => null),
    revokeLocalAgentBinding: vi.fn(() => false),
    replaceLocalAgentBindingCredential: vi.fn(() => false),
    observeLocalAgentBindingPluginDefinition: vi.fn(() => false),
  };
}

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('expected operation to throw');
}

describe('UserControl transition invariants', () => {
  it('rejects cross-state jumps before any repository write', () => {
    const completedRepository = repositoryFor({
      userId: 'user-1',
      locale: 'en',
      onboardingStep: 'done',
    });
    expect(
      thrownBy(() => new UserControl(completedRepository).acknowledgeBookmark()),
    ).toMatchObject({ code: 'USER_CONTROL_TRANSITION_INVALID' });
    expect(completedRepository.transitionOnboarding).not.toHaveBeenCalled();

    const initialRepository = repositoryFor({
      userId: 'user-1',
      locale: null,
      onboardingStep: 'bookmark',
    });
    expect(
      thrownBy(() => new UserControl(initialRepository).completeOnboarding('en')),
    ).toMatchObject({ code: 'USER_CONTROL_TRANSITION_INVALID' });
    expect(initialRepository.completeOnboarding).not.toHaveBeenCalled();
  });

  it('returns already-reached transition targets without a parallel write', () => {
    const languageRepository = repositoryFor({
      userId: 'user-1',
      locale: null,
      onboardingStep: 'language',
    });
    expect(new UserControl(languageRepository).acknowledgeBookmark()).toMatchObject({
      onboardingStep: 'language',
    });
    expect(languageRepository.transitionOnboarding).not.toHaveBeenCalled();

    const completedRepository = repositoryFor({
      userId: 'user-1',
      locale: 'en',
      onboardingStep: 'done',
    });
    expect(new UserControl(completedRepository).completeOnboarding('en')).toMatchObject({
      onboardingStep: 'done',
    });
    expect(completedRepository.completeOnboarding).not.toHaveBeenCalled();

    const initialRepository = repositoryFor({
      userId: 'user-1',
      locale: null,
      onboardingStep: 'bookmark',
    });
    expect(new UserControl(initialRepository).restartOnboarding()).toMatchObject({
      onboardingStep: 'bookmark',
    });
    expect(initialRepository.transitionOnboarding).not.toHaveBeenCalled();
  });

  it('turns every lost required write into a typed invariant failure', () => {
    const failures = [
      thrownBy(() =>
        new UserControl(
          repositoryFor({ userId: 'user-1', locale: null, onboardingStep: 'bookmark' }),
        ).chooseLocale('en'),
      ),
      thrownBy(() =>
        new UserControl(
          repositoryFor({ userId: 'user-1', locale: null, onboardingStep: 'bookmark' }),
        ).acknowledgeBookmark(),
      ),
      thrownBy(() =>
        new UserControl(
          repositoryFor({ userId: 'user-1', locale: null, onboardingStep: 'language' }),
        ).completeOnboarding('en'),
      ),
      thrownBy(() =>
        new UserControl(
          repositoryFor({ userId: 'user-1', locale: 'en', onboardingStep: 'done' }),
        ).restartOnboarding(),
      ),
    ];

    for (const failure of failures) {
      expect(failure).toMatchObject({ code: 'USER_CONTROL_STATE_CORRUPT' });
    }
  });
});
