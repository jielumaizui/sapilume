import { describe, expect, it } from 'vitest';
import {
  UserControlCommandResponseSchema,
  UserControlStateSchema,
} from './user-control-contract.js';

describe('UserControl runtime contract', () => {
  it('rejects a parallel onboarding completion authority', () => {
    const result = UserControlStateSchema.safeParse({
      userId: 'user-1',
      locale: 'en',
      onboardingStep: 'done',
      onboardingCompleted: true,
    });

    expect(result.success).toBe(false);
  });

  it('owns and validates UserControl command responses', () => {
    expect(
      UserControlCommandResponseSchema.safeParse({
        userControl: {
          userId: 'user-1',
          locale: 'en',
          onboardingStep: 'done',
          defaultProjectId: null,
        },
      }).success,
    ).toBe(true);
    expect(
      UserControlCommandResponseSchema.safeParse({
        userControl: {
          userId: 'user-1',
          locale: null,
          onboardingStep: 'done',
          defaultProjectId: null,
        },
      }).success,
    ).toBe(false);
  });
});
